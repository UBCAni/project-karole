"use client";

// The admin pages' pop-ups: Dialog is the window itself (see block-dialog.js for the blocking ones),
// and ConfirmDialog asks before doing something.
import { useEffect, useId, useRef, useState } from "react";
import shared from "../app/admin/admin.module.css";
import styles from "./dialog.module.css";

// The button marked data-focus, if there is one, starts focused; otherwise the first control does.
export function Dialog({ title, subject, onClose, children }) {
    const ref = useRef(null);
    const pressedOutside = useRef(false);
    const titleId = useId();

    useEffect(() => {
        const dialog = ref.current;
        if (!dialog.open) dialog.showModal();
        dialog.querySelector("[data-focus]")?.focus();
    }, []);

    return (
        <dialog
            ref={ref}
            className={styles.dialog}
            aria-labelledby={titleId}
            // Escape, and a press on the page behind it, close it. Only once the press is over, or on a
            // phone it would also press what's under the finger, such as a song; and only if it began
            // there too, so that selecting text can end outside.
            onClose={onClose}
            onPointerDown={(event) => {
                pressedOutside.current = event.target === ref.current;
            }}
            onClick={(event) => {
                if (pressedOutside.current && event.target === ref.current) onClose();
            }}
        >
            <div className={styles.content}>
                <h2 id={titleId}>{title}</h2>
                {subject && <p className={styles.subject}>{subject}</p>}
                {children}
            </div>
        </dialog>
    );
}

// What a pop-up's button does: run(action) closes the pop-up once the action has worked, or keeps it
// open with `error` saying why it didn't. One closed while still busy (with Escape, say) is left alone,
// as another may be open by then; its error goes to onError, to show on the page.
export function useDialogAction({ onError, onClose }) {
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const isOpen = useRef(false);

    useEffect(() => {
        isOpen.current = true;
        return () => {
            isOpen.current = false;
        };
    }, []);

    async function run(action) {
        setBusy(true);
        setError("");
        try {
            await action();
            if (isOpen.current) onClose();
        } catch (actionError) {
            if (isOpen.current) {
                setError(actionError.message);
                setBusy(false);
            } else {
                onError(actionError.message);
            }
        }
    }

    return { busy, error, setError, run };
}

// "Are you sure?": what will happen (`text`), then Cancel and a button named after the action.
// tone "go" is aqua, "warn" yellow and "danger" red; a danger one starts on Cancel, so that Enter alone
// doesn't do it. onConfirm does the action, and throws an error with a message to show if it didn't
// work. That message goes to onError instead if the pop-up was closed before it came.
export function ConfirmDialog({
    title,
    subject,
    text,
    action,
    busyAction,
    tone = "warn",
    onConfirm,
    onError,
    onClose,
}) {
    const { busy, error, run } = useDialogAction({ onError, onClose });

    return (
        <Dialog title={title} subject={subject} onClose={onClose}>
            {text && <p className={styles.text}>{text}</p>}
            {error && <p className={`${shared.error} ${styles.error}`} role="alert">{error}</p>}
            <div className={styles.actions}>
                <button type="button" onClick={onClose} data-focus={tone === "danger" || undefined}>Cancel</button>
                <button
                    className={styles[tone]}
                    type="button"
                    onClick={() => run(onConfirm)}
                    disabled={busy}
                    data-focus={tone !== "danger" || undefined}
                >
                    {busy ? busyAction : action}
                </button>
            </div>
        </Dialog>
    );
}
