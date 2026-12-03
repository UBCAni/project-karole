"use client";

// The pop-ups for blocking a song: BlockDialog asks why (optional) before blocking it, and
// ReasonDialog shows a blocked song's whole reason, and can edit it.
import { useEffect, useId, useRef, useState } from "react";
import shared from "../app/admin/admin.module.css";
import { Dialog, useDialogAction } from "./dialog";
import styles from "./dialog.module.css";

// The same limit as the backend's BlockNote.
const MAX_NOTE_LENGTH = 500;

// The song is also deleted from the queue unless the switch is turned off. Pass inQueue only if it's
// known to be there. onSubmit gets the reason typed and whether to delete it, and throws an error with a message to show if it didn't work. That
// message goes to onError instead if the pop-up was closed before it came.
export function BlockDialog({ song, inQueue = false, onSubmit, onError, onClose }) {
    const [note, setNote] = useState("");
    const [alsoDelete, setAlsoDelete] = useState(true);
    const { busy, error, run } = useDialogAction({ onError, onClose });

    function submit(event) {
        event.preventDefault();
        run(() => onSubmit(note.trim(), alsoDelete));
    }

    return (
        <Dialog title="Block" subject={song} onClose={onClose}>
            <form className={styles.form} onSubmit={submit}>
                <label>
                    <span>Reason (optional, only admins see it)</span>
                    <textarea
                        value={note}
                        onChange={(event) => setNote(event.target.value)}
                        maxLength={MAX_NOTE_LENGTH}
                        rows={4}
                        autoFocus
                    />
                </label>
                <button
                    className={styles.toggle}
                    type="button"
                    role="switch"
                    aria-checked={alsoDelete}
                    onClick={() => setAlsoDelete(!alsoDelete)}
                >
                    <span className={styles.track}><span className={styles.thumb} /></span>
                    {inQueue ? "Also delete it from the queue" : "Also delete it if it's in the queue"}
                </button>
                {error && <p className={`${shared.error} ${styles.error}`} role="alert">{error}</p>}
                <div className={styles.actions}>
                    <button type="button" onClick={onClose}>Cancel</button>
                    <button className={styles.warn} type="submit" disabled={busy}>
                        {busy ? "Blocking..." : "Block"}
                    </button>
                </div>
            </form>
        </Dialog>
    );
}

// The whole reason, in a box that scrolls. It can't be changed until Edit is pressed, so it isn't by
// mistake; a song with no reason yet starts with the box to type one in. onSubmit and onError are as in
// BlockDialog.
export function ReasonDialog({ song, note, onSubmit, onError, onClose }) {
    const [editing, setEditing] = useState(!note);
    const [draft, setDraft] = useState(note);
    const { busy, error, setError, run } = useDialogAction({ onError, onClose });
    const labelId = useId();
    const textRef = useRef(null);

    // The typing spot starts after the last word.
    useEffect(() => {
        if (editing) textRef.current.setSelectionRange(note.length, note.length);
        // Only when editing starts.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [editing]);

    function edit() {
        setDraft(note);
        setError("");
        setEditing(true);
    }

    function submit(event) {
        event.preventDefault();
        run(() => onSubmit(draft.trim()));
    }

    if (!editing) {
        return (
            <Dialog title="Why it's blocked" subject={song} onClose={onClose}>
                <div className={styles.reading}>
                    <span id={labelId}>Reason (only admins see it)</span>
                    {/* Focusable so the arrow keys scroll it. */}
                    <div className={styles.reason} role="region" aria-labelledby={labelId} tabIndex={0}>{note}</div>
                </div>
                <div className={styles.actions}>
                    <button type="button" onClick={onClose} autoFocus>Close</button>
                    <button className={styles.warn} type="button" onClick={edit}>Edit</button>
                </div>
            </Dialog>
        );
    }

    return (
        <Dialog title={note ? "Edit the reason" : "Add a reason"} subject={song} onClose={onClose}>
            <form className={styles.form} onSubmit={submit}>
                <label>
                    <span>Reason (only admins see it)</span>
                    <textarea
                        ref={textRef}
                        value={draft}
                        onChange={(event) => setDraft(event.target.value)}
                        maxLength={MAX_NOTE_LENGTH}
                        rows={7}
                        autoFocus
                    />
                </label>
                {error && <p className={`${shared.error} ${styles.error}`} role="alert">{error}</p>}
                <div className={styles.actions}>
                    <button type="button" onClick={note && !busy ? () => setEditing(false) : onClose}>Cancel</button>
                    <button className={styles.warn} type="submit" disabled={busy || draft.trim() === note.trim()}>
                        {busy ? "Saving..." : "Save"}
                    </button>
                </div>
            </form>
        </Dialog>
    );
}
