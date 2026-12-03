"use client";

import { useEffect, useRef, useState } from "react";
import { BACKEND_URI } from "../../../lib/config";
import { adminFetch } from "../../../lib/admin-auth";
import { getErrorMessage, statusMessage } from "../../../lib/api-error";
import { loadCombineQueues, saveCombineQueues } from "../../../lib/merge-queues";
import AdminHeader from "../../../components/admin-header";
import { ConfirmDialog } from "../../../components/dialog";
import OverlayScrollbar from "../../../components/overlay-scrollbar";
import ListResizeHandle from "../../../components/list-resize-handle";
import shared from "../admin.module.css";
import styles from "./page.module.css";

// Column widths for the names list, used by both its title row and its rows so they line up.
function NameColumns() {
    return (
        <colgroup>
            <col className={styles.idColumn} />
            <col className={styles.nameColumn} />
            <col />
            <col className={styles.statusColumn} />
        </colgroup>
    );
}

// What can be done to one name, and how its pop-up asks.
const NAME_ACTIONS = {
    "to-name": {
        url: "/names/to_name",
        method: "POST",
        question: {
            title: "Separate name",
            action: "Separate",
            busyAction: "Separating...",
            tone: "go",
        },
    },
    blacklist: {
        url: "/names/blacklist",
        method: "POST",
        question: {
            title: "Blacklist name",
            text: "Songs can't be added under it.",
            action: "Blacklist",
            busyAction: "Saving...",
            tone: "warn",
        },
    },
    unblacklist: {
        url: "/names/unblacklist",
        method: "POST",
        question: {
            title: "Unblacklist name",
            text: "Songs can be added under it again.",
            action: "Unblacklist",
            busyAction: "Saving...",
            tone: "go",
        },
    },
    delete: {
        url: "/names/delete",
        method: "DELETE",
        question: {
            title: "Delete name",
            action: "Delete",
            busyAction: "Deleting...",
            tone: "danger",
        },
    },
};

export default function AdminNames() {
    const [names, setNames] = useState([]);
    const [newName, setNewName] = useState("");
    const [search, setSearch] = useState("");
    const [status, setStatus] = useState("loading");
    const [error, setError] = useState("");
    const [message, setMessage] = useState("");
    const [draggedName, setDraggedName] = useState("");
    const [draggedIsPrimary, setDraggedIsPrimary] = useState(false);
    // True once Merge into... is pressed: the next name pressed is the one to merge into.
    const [merging, setMerging] = useState(false);
    // The NAME_ACTIONS box a name is being dragged over, if it takes that name.
    const [dropAction, setDropAction] = useState(null);
    const [combineQueues, setCombineQueues] = useState(true);
    // What the pop-up is asking about, while it's open: ConfirmDialog's props.
    const [confirmation, setConfirmation] = useState(null);
    const namesBodyRef = useRef(null);
    // The names list height the admin dragged to, in pixels, until the page reloads. Without one
    // the list uses its default height from the stylesheet.
    const [listHeight, setListHeight] = useState(null);

    // Names matching the search (the main name or any alternate), alphabetical.
    const query = search.trim().toLowerCase();
    const shownNames = names
        .filter((entry) => !query || [entry.name, ...entry.name_alt].some((name) => name.toLowerCase().includes(query)))
        .sort((first, second) => first.name.localeCompare(second.name));

    async function loadNames() {
        try {
            const response = await adminFetch(`${BACKEND_URI}/names/`, { cache: "no-store" });
            if (!response.ok) throw new Error(statusMessage(response.status));
            setNames(await response.json());
            setStatus("ready");
        } catch (requestError) {
            setError(requestError.message);
            setStatus("error");
        }
    }

    useEffect(() => {
        Promise.resolve().then(loadNames);
        Promise.resolve().then(() => setCombineQueues(loadCombineQueues()));
    }, []);

    function changeCombineQueues(combine) {
        setCombineQueues(combine);
        saveCombineQueues(combine);
    }

    // Throws an error saying why if it didn't work; the pop-up shows it itself.
    async function changeNames(url, options = {}) {
        setError("");
        setMessage("");
        const response = await adminFetch(`${BACKEND_URI}${url}`, options);
        const result = await response.json().catch(() => null);
        if (!response.ok) {
            throw new Error(getErrorMessage(result, response));
        }
        await loadNames();
        return result;
    }

    // The same, with the error shown on the page.
    async function request(url, options) {
        try {
            return await changeNames(url, options);
        } catch (requestError) {
            setError(requestError.message);
            return null;
        }
    }

    async function addName(event) {
        event.preventDefault();
        const name = newName.trim();
        if (!name) return;

        const result = await request("/names/add?create_pending_operation=false", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name }),
        });
        if (result) {
            setNewName("");
            setMessage(result.found ? "That name already exists." : "Name added.");
        }
    }

    function flushNames() {
        setConfirmation({
            title: "Flush names database",
            text: "This permanently deletes every managed name.",
            action: "Flush names",
            busyAction: "Flushing...",
            tone: "danger",
            onConfirm: () => changeNames("/names/flush", { method: "DELETE" }),
        });
    }

    function startDrag(name, isPrimary) {
        setDraggedName(name);
        setDraggedIsPrimary(isPrimary);
        setMerging(false);
    }

    function endDrag() {
        setDraggedName("");
        setDraggedIsPrimary(false);
        setMerging(false);
        setDropAction(null);
    }

    // Touch screens can't drag, so tapping a name selects it instead, and the bar at the
    // bottom of the screen offers the same actions as the drop zones.
    function toggleSelect(event, name, isPrimary) {
        // While merging, pressing another name counts as pressing its row (see mergeIntoRow).
        if (merging && name !== draggedName) return;
        event.stopPropagation();
        if (draggedName === name) {
            endDrag();
        } else {
            startDrag(name, isPrimary);
        }
    }

    async function mergeNames(name, targetName) {
        await changeNames(`/names/to_alt?combine_queues=${combineQueues}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: targetName, name_alt: name }),
        });
        endDrag();
    }

    // Asks first, for a name dropped on a row, a row pressed while a name is selected, or a second
    // name pressed after Merge into... (an alternate counts as its main name).
    function mergeIntoRow(targetName) {
        const name = draggedName;
        if (!name || !draggedIsPrimary || name === targetName) return;
        setConfirmation({
            title: "Merge names",
            text: `"${name}" becomes an alternate of "${targetName}".`,
            action: "Merge",
            busyAction: "Merging...",
            tone: "go",
            onConfirm: () => mergeNames(name, targetName),
        });
    }

    // Why an action can't be done to the selected or dragged name, if it can't.
    function whyNot(actionKey) {
        const isBlacklisted = names.find((entry) => entry.name === draggedName)?.blacklist;
        if (actionKey === "merge") {
            if (!draggedIsPrimary) return "Already an alternate; separate it first";
            if (names.length < 2) return "There's no other name";
        }
        if (actionKey === "to-name" && draggedIsPrimary) return "Already a main name";
        if (actionKey === "blacklist") {
            if (!draggedIsPrimary) return "Only main names can be blacklisted";
            if (isBlacklisted) return "Already blacklisted";
        }
        if (actionKey === "unblacklist") {
            if (!draggedIsPrimary) return "Only main names can be unblacklisted";
            if (!isBlacklisted) return "Not blacklisted";
        }
        return null;
    }

    // Asks first, for a name dropped on one of the NAME_ACTIONS or its button in the selection bar.
    function confirmAction(actionKey) {
        const name = draggedName;
        if (!name || whyNot(actionKey)) return;
        const { url, method, question } = NAME_ACTIONS[actionKey];
        const mainName = names.find((entry) => entry.name_alt.includes(name))?.name;
        setConfirmation({
            ...question,
            subject: name,
            ...(actionKey === "to-name" && {
                text: `It stops being an alternate of "${mainName}" and becomes a name of its own. Songs already in the queue stay under "${mainName}".`,
            }),
            onConfirm: async () => {
                await changeNames(url, {
                    method,
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ name }),
                });
                endDrag();
            },
        });
    }

    function allowDrop(event) {
        event.preventDefault();
    }

    // What makes a box take the dragged name for one of the NAME_ACTIONS, and fill with the color of
    // that action's pop-up while the name is over it. An action that can't be done to the name
    // doesn't take it.
    function dropZoneFor(actionKey) {
        const fill = dropAction === actionKey ? styles[NAME_ACTIONS[actionKey].question.tone] : "";
        const color = { blacklist: styles.blacklistZone, delete: styles.deleteZone }[actionKey] ?? "";
        return {
            className: `${styles.dropZone} ${color} ${fill}`,
            onDragOver: (event) => {
                if (!draggedName || whyNot(actionKey)) return;
                allowDrop(event);
                setDropAction(actionKey);
            },
            onDragLeave: () => setDropAction(null),
            onDrop: () => {
                setDropAction(null);
                confirmAction(actionKey);
            },
        };
    }

    // Dragging a name near the top or bottom of the names list scrolls it, faster the closer
    // the pointer is to the edge, so rows out of view can still be reached.
    function scrollWhileDragging(event) {
        const box = event.currentTarget;
        const { top, bottom } = box.getBoundingClientRect();
        const edge = Math.min(64, (bottom - top) / 4);
        if (event.clientY < top + edge) {
            box.scrollTop -= Math.ceil(18 * (1 - (event.clientY - top) / edge));
        } else if (event.clientY > bottom - edge) {
            box.scrollTop += Math.ceil(18 * (1 - (bottom - event.clientY) / edge));
        }
    }

    return (
        <main className={shared.page}>
            <AdminHeader />
            <section className={shared.panel}>
                <div className={shared.heading}>
                    <div>
                        <p className={shared.eyebrow}>Admin / Names</p>
                        <h1>Manage names</h1>
                    </div>
                </div>

                <form className={styles.addForm} onSubmit={addName}>
                    <label htmlFor="new-name">Add a name</label>
                    <input
                        id="new-name"
                        value={newName}
                        onChange={(event) => setNewName(event.target.value)}
                        placeholder="Enter a name"
                        maxLength={30}
                        required
                    />
                    <button className={shared.button} type="submit">Add name</button>
                </form>

                {error && <p className={shared.error} role="alert">{error}</p>}
                {message && <p className={shared.success} role="status">{message}</p>}
                {status === "loading" && <p className={shared.message}>Loading names...</p>}
                {status === "ready" && names.length > 0 && (
                    <label className={styles.search}>
                        <span>Search names</span>
                        <input
                            type="search"
                            value={search}
                            onChange={(event) => setSearch(event.target.value)}
                            placeholder="Name or alternate name"
                        />
                    </label>
                )}
                {status === "ready" && names.length === 0 && <p className={shared.message}>No managed names.</p>}
                {status === "ready" && names.length > 0 && shownNames.length === 0 && (
                    <p className={shared.message}>No names match &quot;{search.trim()}&quot;.</p>
                )}
                {status === "ready" && shownNames.length > 0 && (
                    // The column titles are a table of their own above the scrolling rows, so rows never
                    // slide under them; both tables share the same column widths.
                    <div className={`${shared.tableWrap} ${styles.namesList}`}>
                        <div className={styles.namesHead}>
                            <table>
                                <NameColumns />
                                <thead>
                                    <tr>
                                        <th>ID</th>
                                        <th>Name</th>
                                        <th>Alternate names</th>
                                        <th>Status</th>
                                    </tr>
                                </thead>
                            </table>
                        </div>
                        <div className={styles.namesBodyWrap}>
                            <div
                                ref={namesBodyRef}
                                className={styles.namesBody}
                                // Still capped by the window, so it fits if the window gets smaller.
                                style={listHeight ? { maxHeight: `min(${listHeight}px, 90vh)` } : undefined}
                                onDragOver={scrollWhileDragging}
                            >
                                <table>
                                    <NameColumns />
                                    <tbody>
                                        {shownNames.map((entry) => (
                                                <tr
                                                    key={entry.name_id}
                                                    className={draggedIsPrimary && draggedName !== entry.name ? styles.target : ""}
                                                    onDragOver={allowDrop}
                                                    onDrop={() => mergeIntoRow(entry.name)}
                                                    onClick={() => mergeIntoRow(entry.name)}
                                                >
                                                    <td data-label="ID">{entry.name_id}</td>
                                                    <td className={shared.name} data-label="Name">
                                                        <button
                                                            type="button"
                                                            className={`${styles.draggableName} ${draggedName === entry.name ? styles.selected : merging ? styles.mergeTarget : ""}`}
                                                            aria-pressed={draggedName === entry.name}
                                                            draggable
                                                            onClick={(event) => toggleSelect(event, entry.name, true)}
                                                            onDragStart={() => startDrag(entry.name, true)}
                                                            onDragEnd={endDrag}
                                                        >
                                                            {entry.name}
                                                        </button>
                                                    </td>
                                                    <td className={styles.alternates} data-label="Alternates">
                                                        {entry.name_alt.length > 0 ? entry.name_alt.map((alternate) => (
                                                            <button
                                                                type="button"
                                                                className={`${styles.draggableName} ${draggedName === alternate ? styles.selected : ""}`}
                                                                aria-pressed={draggedName === alternate}
                                                                draggable
                                                                key={alternate}
                                                                onClick={(event) => toggleSelect(event, alternate, false)}
                                                                onDragStart={() => startDrag(alternate, false)}
                                                                onDragEnd={endDrag}
                                                            >
                                                                {alternate}
                                                            </button>
                                                        )) : "-"}
                                                    </td>
                                                    <td data-label="Status">
                                                        <span className={entry.blacklist ? styles.blacklisted : styles.active}>
                                                            {entry.blacklist ? "Blacklisted" : "Active"}
                                                        </span>
                                                    </td>
                                                </tr>
                                            ))}
                                    </tbody>
                                </table>
                            </div>
                            <OverlayScrollbar
                                targetRef={namesBodyRef}
                                classNames={{
                                    track: styles.scrollTrack,
                                    thumb: styles.scrollThumb,
                                    dragging: styles.scrollDragging,
                                    scrolling: styles.scrollScrolling,
                                    shade: styles.scrollShade,
                                    shadeHidden: styles.scrollShadeHidden,
                                }}
                            />
                        </div>
                        <ListResizeHandle
                            targetRef={namesBodyRef}
                            value={listHeight}
                            onResize={setListHeight}
                            onReset={() => setListHeight(null)}
                            className={styles.resizeHandle}
                        />
                    </div>
                )}

                <label className={styles.combineQueues}>
                    <input
                        type="checkbox"
                        checked={combineQueues}
                        onChange={(event) => changeCombineQueues(event.target.checked)}
                    />
                    <span>
                        <strong>Combine queues when merging names</strong>
                        {combineQueues
                            ? "Both names' songs count as one person's turns. Their waiting songs line up again with the usual 10–30 minute delay, counted from when each song was added. Songs already sung stay where they are."
                            : "The merged name's songs keep their places and only change name."}
                    </span>
                </label>

                <p className={styles.hint}>
                    <span className={styles.dragHint}>Drag a name onto another name to merge them, or onto an action. Or click a name to choose what to do with it.</span>
                    <span className={styles.tapHint}>Tap a name to choose what to do with it.</span>
                </p>
                <div className={styles.dropZones}>
                    <div {...dropZoneFor("to-name")}>
                        <strong>Separate</strong>
                        <span>Drop an alternate name here to make it a name of its own.</span>
                    </div>
                    <div {...dropZoneFor("blacklist")}>
                        <strong>Blacklist</strong>
                        <span>Drop a primary name here.</span>
                    </div>
                    <div {...dropZoneFor("unblacklist")}>
                        <strong>Unblacklist</strong>
                        <span>Drop a blacklisted name here.</span>
                    </div>
                    <div {...dropZoneFor("delete")}>
                        <strong>Delete</strong>
                        <span>Drop any name here to remove it.</span>
                    </div>
                </div>

                {draggedName && (
                    <div className={styles.selectionBar} data-bottom-bar role="region" aria-label="Selected name">
                        <p>
                            <strong>{draggedName}</strong>
                            {draggedIsPrimary && (
                                <>
                                    {" · "}
                                    <span className={styles.pointerWord}>click</span>
                                    <span className={styles.touchWord}>tap</span>
                                    {merging ? " the name to merge it into" : " another name's row to merge it into that name"}
                                </>
                            )}
                        </p>
                        {/* Merging, then the same four actions as the drop zones, in the same order. One
                            that can't be done to this name is shown disabled, with the reason. */}
                        <div className={styles.selectionActions}>
                            {[
                                ["merge", "Merge into..."],
                                ["to-name", "Separate"],
                                ["blacklist", "Blacklist"],
                                ["unblacklist", "Unblacklist"],
                            ].map(([action, label]) => [action, label, whyNot(action)]).map(([action, label, reason]) => (
                                <button
                                    type="button"
                                    key={action}
                                    className={action === "blacklist" ? styles.blacklistAction : undefined}
                                    disabled={Boolean(reason)}
                                    title={reason || undefined}
                                    aria-label={reason ? `${label} (${reason})` : undefined}
                                    aria-pressed={action === "merge" ? merging : undefined}
                                    onClick={() => (action === "merge" ? setMerging(!merging) : confirmAction(action))}
                                >
                                    {label}
                                </button>
                            ))}
                            <button type="button" className={styles.deleteAction} onClick={() => confirmAction("delete")}>Delete</button>
                            <button type="button" onClick={endDrag}>Cancel</button>
                        </div>
                    </div>
                )}

                <div className={shared.dangerZone}>
                    <p>Destructive actions</p>
                    <button className={shared.flushButton} onClick={flushNames}>Flush names database</button>
                </div>
            </section>
            {confirmation && (
                <ConfirmDialog {...confirmation} onError={setError} onClose={() => setConfirmation(null)} />
            )}
        </main>
    );
}