"use client";

// The "Blocked songs" box on the admin Playlist page: block a video by searching for it or pasting
// its link, and find and unblock the ones already blocked. The list looks and resizes like the one
// on the Names page, whose styles it shares.
import { useRef, useState } from "react";
import { BACKEND_URI } from "../lib/config";
import { adminFetch } from "../lib/admin-auth";
import { getErrorMessage } from "../lib/api-error";
import { formatLength } from "../lib/queue-time";
import { normalizeYouTubeUrl } from "../lib/youtube";
import { BlockDialog, ReasonDialog } from "./block-dialog";
import ListResizeHandle from "./list-resize-handle";
import OverlayScrollbar from "./overlay-scrollbar";
import SongThumbnail from "./song-thumbnail";
import YouTubeSearch from "./youtube-search";
import shared from "../app/admin/admin.module.css";
import list from "../app/admin/names/page.module.css";
import styles from "./blocked-songs.module.css";

function reasonLabel(song) {
    return song.reason === "too_long" ? "Too long" : "By an admin";
}

// The start of the reason typed for it, or "Add reason"; pressing it opens the whole reason.
function NoteButton({ song, onOpen, className = "" }) {
    return (
        <button
            className={`${styles.noteButton} ${song.note ? "" : styles.addNote} ${className}`}
            type="button"
            onClick={() => onOpen(song)}
            title={song.note ? "Read the whole reason" : "Say why it's blocked"}
            aria-label={`${song.note ? "Open the reason for" : "Add a reason for"} ${song.youtube_title}`}
        >
            {song.note && <span>{song.note}</span>}
            <strong>{song.note ? "Open" : "Add reason"}</strong>
        </button>
    );
}

function lengthLabel(song) {
    return song.duration ? formatLength(song.duration) : "Unknown length";
}

// Column widths, used by both the title row and the rows so they line up.
function Columns() {
    return (
        <colgroup>
            <col />
            <col className={`${styles.reasonColumn} ${styles.wideCell}`} />
            <col className={`${styles.lengthColumn} ${styles.wideCell}`} />
            <col className={styles.actionColumn} />
        </colgroup>
    );
}

// onChange reloads the list (and the queue) after something is blocked or unblocked.
export default function BlockedSongs({ blocked, failed, onChange }) {
    const [url, setUrl] = useState("");
    const [filter, setFilter] = useState("");
    // The link being blocked, while the pop-up asking for a reason is open.
    const [blockTarget, setBlockTarget] = useState(null);
    // The blocked song whose whole reason is open.
    const [openReason, setOpenReason] = useState(null);
    // Shown in this box rather than at the top of the page, which may be far up.
    const [error, setError] = useState("");
    const [message, setMessage] = useState("");
    const bodyRef = useRef(null);
    // The height the admin dragged the list to, in pixels, until the page reloads.
    const [height, setHeight] = useState(null);

    const query = filter.trim().toLowerCase();
    const shown = (blocked ?? []).filter((song) =>
        !query || [song.youtube_title, song.name, song.url, song.note, reasonLabel(song)].some((text) => text?.toLowerCase().includes(query)));

    async function request(path, options) {
        const response = await adminFetch(`${BACKEND_URI}/playlist/${path}`, options);
        const result = await response.json().catch(() => null);
        if (!response.ok) {
            throw new Error(getErrorMessage(result, response));
        }
        await onChange();
        return result;
    }

    function askReason(event) {
        event.preventDefault();
        setError("");
        setMessage("");
        const link = normalizeYouTubeUrl(url);
        if (link.error) {
            setError(link.error);
            return;
        }
        setBlockTarget(link.url);
    }

    async function block(note, alsoDelete) {
        const result = await request("block_link", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url: blockTarget, note, delete: alsoDelete }),
        });
        // Unless another link was put there while this one was being blocked.
        setUrl((current) => (normalizeYouTubeUrl(current).url === blockTarget ? "" : current));
        setMessage(`Blocked "${result.youtube_title}"${result.deleted ? " and deleted it from the queue" : ""}.`);
    }

    async function saveReason(note) {
        await request(`blocked_note?url_id=${encodeURIComponent(openReason.url_id)}`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ note }),
        });
        setError("");
        setMessage(`Saved the reason for "${openReason.youtube_title}".`);
    }

    async function unblock(song) {
        setError("");
        setMessage("");
        try {
            await request(`blocked?url_id=${encodeURIComponent(song.url_id)}`, { method: "DELETE" });
            setMessage(`Unblocked "${song.youtube_title}".`);
        } catch (requestError) {
            setError(requestError.message);
        }
    }

    return (
        <section className={styles.blocked} id="blocked-songs">
            <h2>Blocked songs</h2>
            <p className={styles.intro}>
                These can&apos;t be added to the queue. Block a queued song from its &quot;...&quot; menu, or any song here.
            </p>
            <YouTubeSearch
                onPick={(video) => {
                    setUrl(video.url);
                    setError("");
                    setMessage("");
                }}
            />
            <form className={styles.form} onSubmit={askReason}>
                <input
                    type="text"
                    inputMode="url"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    value={url}
                    onChange={(event) => setUrl(event.target.value)}
                    placeholder="https://youtube.com/watch?v=..."
                    aria-label="YouTube link to block"
                    required
                />
                <button type="submit">Block</button>
            </form>

            {error && <p className={`${shared.error} ${styles.note}`} role="alert">{error}</p>}
            {message && <p className={`${shared.success} ${styles.note}`} role="status">{message}</p>}
            {failed && <p className={`${shared.error} ${styles.note}`} role="alert">The blocked songs couldn&apos;t be loaded.</p>}
            {!failed && blocked === null && <p className={styles.intro}>Loading blocked songs...</p>}
            {!failed && blocked?.length === 0 && <p className={styles.intro}>No blocked songs.</p>}

            {blocked?.length > 0 && (
                <label className={`${list.search} ${styles.filter}`}>
                    <span>Filter list</span>
                    <input
                        type="search"
                        value={filter}
                        onChange={(event) => setFilter(event.target.value)}
                        placeholder="Title, singer, link or reason"
                    />
                </label>
            )}
            {blocked?.length > 0 && shown.length === 0 && (
                <p className={styles.intro}>No blocked songs match &quot;{filter.trim()}&quot;.</p>
            )}
            {shown.length > 0 && (
                <div className={`${shared.tableWrap} ${list.namesList}`}>
                    <div className={list.namesHead}>
                        <table>
                            <Columns />
                            <thead>
                                <tr>
                                    <th>Song</th>
                                    <th className={styles.wideCell}>Reason</th>
                                    <th className={styles.wideCell}>Length</th>
                                    <th aria-label="Actions" />
                                </tr>
                            </thead>
                        </table>
                    </div>
                    <div className={list.namesBodyWrap}>
                        <div
                            ref={bodyRef}
                            className={`${list.namesBody} ${styles.body}`}
                            style={height ? { maxHeight: `min(${height}px, 90vh)` } : undefined}
                        >
                            <table>
                                <Columns />
                                <tbody>
                                    {shown.map((song) => (
                                        <tr key={song.url_id}>
                                            <td className={styles.songCell}>
                                                <div className={styles.song}>
                                                    <SongThumbnail song={song} className={styles.thumb} />
                                                    <div className={styles.details}>
                                                        <a href={song.url} target="_blank" rel="noreferrer" title={song.youtube_title}>
                                                            {song.youtube_title}
                                                        </a>
                                                        {song.name && <span>Added by {song.name}</span>}
                                                        <span className={styles.phoneMeta}>
                                                            <span>{reasonLabel(song)}</span>
                                                            <span>{lengthLabel(song)}</span>
                                                        </span>
                                                        <NoteButton song={song} onOpen={setOpenReason} className={styles.phoneNote} />
                                                    </div>
                                                </div>
                                            </td>
                                            <td className={styles.wideCell}>
                                                {reasonLabel(song)}
                                                <NoteButton song={song} onOpen={setOpenReason} />
                                            </td>
                                            <td className={styles.wideCell}>{lengthLabel(song)}</td>
                                            <td className={styles.actionCell}>
                                                <button className={styles.unblock} type="button" onClick={() => unblock(song)}>
                                                    Unblock
                                                </button>
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                        <OverlayScrollbar
                            targetRef={bodyRef}
                            classNames={{
                                track: list.scrollTrack,
                                thumb: list.scrollThumb,
                                dragging: list.scrollDragging,
                                scrolling: list.scrollScrolling,
                                shade: list.scrollShade,
                                shadeHidden: list.scrollShadeHidden,
                            }}
                        />
                    </div>
                    <ListResizeHandle
                        targetRef={bodyRef}
                        value={height}
                        onResize={setHeight}
                        onReset={() => setHeight(null)}
                        className={list.resizeHandle}
                        label="Resize the blocked songs list"
                    />
                </div>
            )}

            {blockTarget && (
                <BlockDialog song={blockTarget} onSubmit={block} onError={setError} onClose={() => setBlockTarget(null)} />
            )}
            {openReason && (
                <ReasonDialog
                    song={openReason.youtube_title}
                    note={openReason.note || ""}
                    onSubmit={saveReason}
                    onError={setError}
                    onClose={() => setOpenReason(null)}
                />
            )}
        </section>
    );
}
