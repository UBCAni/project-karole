"use client";

import { useEffect, useRef, useState } from "react";
import { BACKEND_URI } from "../../../lib/config";
import { adminFetch } from "../../../lib/admin-auth";
import AdminHeader from "../../../components/admin-header";
import { ConfirmDialog } from "../../../components/dialog";
import shared from "../admin.module.css";
import styles from "./page.module.css";
import { getErrorMessage, statusMessage } from "../../../lib/api-error";
import { loadCombineQueues, saveCombineQueues } from "../../../lib/merge-queues";

// Names change on the Names page and singers' songs bring new suggestions, so the list
// refreshes itself this often while the page is in view, and whenever the admin comes back to it.
const REFRESH_MS = 5000;

export default function AdminOperations() {
    const [operations, setOperations] = useState([]);
    const [status, setStatus] = useState("loading");
    const [error, setError] = useState("");
    const [message, setMessage] = useState("");
    const [combineQueues, setCombineQueues] = useState(true);
    // What the pop-up is asking about, while it's open: ConfirmDialog's props.
    const [confirmation, setConfirmation] = useState(null);
    // Counts list requests, so an older answer that arrives after a newer one is ignored.
    const latestLoad = useRef(0);

    async function loadOperations() {
        const load = ++latestLoad.current;
        try {
            const response = await adminFetch(`${BACKEND_URI}/operation/`, { cache: "no-store" });
            if (!response.ok) throw new Error(statusMessage(response.status));
            const result = await response.json();
            if (load !== latestLoad.current) return;
            setOperations(result);
            setStatus("ready");
        } catch (requestError) {
            if (load !== latestLoad.current) return;
            setError(requestError.message);
            // A failed refresh keeps showing the list already loaded.
            setStatus((current) => (current === "ready" ? current : "error"));
        }
    }

    useEffect(() => {
        Promise.resolve().then(loadOperations);
        Promise.resolve().then(() => setCombineQueues(loadCombineQueues()));

        function refreshIfVisible() {
            if (document.visibilityState === "visible") loadOperations();
        }
        const timer = window.setInterval(refreshIfVisible, REFRESH_MS);
        window.addEventListener("focus", refreshIfVisible);
        document.addEventListener("visibilitychange", refreshIfVisible);
        return () => {
            window.clearInterval(timer);
            window.removeEventListener("focus", refreshIfVisible);
            document.removeEventListener("visibilitychange", refreshIfVisible);
        };
    }, []);

    function changeCombineQueues(combine) {
        setCombineQueues(combine);
        saveCombineQueues(combine);
    }

    // Throws an error saying why if it didn't work, which the pop-up shows; otherwise doneMessage gets
    // the backend's answer and says what to show on the page.
    async function runOperation(url, options, doneMessage) {
        setError("");
        setMessage("");
        const response = await adminFetch(`${BACKEND_URI}/operation/${url}`, options);
        const result = await response.json().catch(() => null);
        if (!response.ok) {
            throw new Error(getErrorMessage(result, response));
        }
        await loadOperations();
        setMessage(doneMessage(result));
    }

    function matchOperation(operation) {
        setConfirmation({
            title: "Match names",
            text: `Match "${operation.name_alt}" as an alternate of "${operation.name}"?`,
            action: "Match",
            busyAction: "Matching...",
            tone: "go",
            // Matching merges two names, so it follows the combine queues checkbox.
            onConfirm: () => runOperation(`handle?combine_queues=${combineQueues}`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ po_id: operation.po_id }),
            }, () => "Operation matched."),
        });
    }

    function ignoreOperation(operation) {
        setConfirmation({
            title: "Ignore operation",
            text: `Ignore this pending operation for "${operation.name_alt}"?`,
            action: "Ignore",
            busyAction: "Ignoring...",
            tone: "danger",
            onConfirm: () => runOperation("delete", {
                method: "DELETE",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ po_id: operation.po_id }),
            }, () => "Operation ignored."),
        });
    }

    function matchAll() {
        setConfirmation({
            title: "Match all",
            text: "Match every pending operation?",
            action: "Match all",
            busyAction: "Matching...",
            tone: "go",
            onConfirm: () => runOperation(
                `handle_all?combine_queues=${combineQueues}`,
                { method: "POST" },
                (matched) => `Matched ${matched.length} pending operation${matched.length === 1 ? "" : "s"}.`,
            ),
        });
    }

    function ignoreAll() {
        setConfirmation({
            title: "Ignore all",
            text: "This permanently ignores every pending operation.",
            action: "Ignore all",
            busyAction: "Ignoring...",
            tone: "danger",
            onConfirm: () => runOperation("flush", { method: "DELETE" }, () => "All pending operations ignored."),
        });
    }

    return (
        <main className={shared.page}>
            <AdminHeader />
            <section className={shared.panel}>
                <div className={shared.heading}>
                    <div>
                        <p className={shared.eyebrow}>Admin / Operations</p>
                        <h1>Pending operations</h1>
                    </div>
                    <div className={styles.headingActions}>
                        <button className="button-primary" onClick={matchAll}>Match all</button>
                        <button className={shared.flushButton} onClick={ignoreAll}>Ignore all</button>
                    </div>
                </div>

                {error && <p className={shared.error} role="alert">{error}</p>}
                {message && <p className={shared.success} role="status">{message}</p>}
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

                {status === "loading" && <p className={shared.message}>Loading pending operations...</p>}
                {status === "ready" && operations.length === 0 && (
                    <p className={shared.message}>No pending operations.</p>
                )}
                {status === "ready" && operations.length > 0 && (
                    <div className={shared.tableWrap}>
                        <table>
                            <thead>
                                <tr>
                                    <th>ID</th>
                                    <th>Primary name</th>
                                    <th>Alternative name</th>
                                    <th>Similarity</th>
                                    <th>Actions</th>
                                </tr>
                            </thead>
                            <tbody>
                                {operations
                                    .slice()
                                    .sort((first, second) => second.score - first.score)
                                    .map((operation) => (
                                        <tr key={operation.po_id}>
                                            <td data-label="ID">{operation.po_id}</td>
                                            <td className={shared.name} data-label="Primary">{operation.name}</td>
                                            <td data-label="Alternative">{operation.name_alt}</td>
                                            <td data-label="Similarity">
                                                <span className={styles.score}>{operation.score.toFixed(1)}%</span>
                                            </td>
                                            <td>
                                                <div className={styles.actions}>
                                                <button onClick={() => matchOperation(operation)}>Match</button>
                                                <button className={styles.delete} onClick={() => ignoreOperation(operation)}>Ignore</button>
                                                </div>
                                            </td>
                                        </tr>
                                    ))}
                            </tbody>
                        </table>
                    </div>
                )}

            </section>
            {confirmation && (
                <ConfirmDialog {...confirmation} onError={setError} onClose={() => setConfirmation(null)} />
            )}
        </main>
    );
}