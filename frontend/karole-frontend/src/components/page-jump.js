"use client";

// Two round buttons in the corner of the page (put on all of them by app/layout.js) that jump to its
// top or bottom. Each hides when the page is already near there, and both do when the page fits on
// screen.
import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import styles from "./page-jump.module.css";

// The pages that don't get the buttons. Add a page's address here to take them off it.
const PAGES_WITHOUT_BUTTONS = ["/add"];

// A page that scrolls less than this, in pixels, counts as fitting on screen.
const MIN_DISTANCE = 48;

function scrollBehavior() {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
}

export function scrollToElement(id) {
    document.getElementById(id)?.scrollIntoView({ behavior: scrollBehavior() });
}

export default function PageJump() {
    const pathname = usePathname();
    return PAGES_WITHOUT_BUTTONS.includes(pathname) ? null : <JumpButtons />;
}

function JumpButtons() {
    const [place, setPlace] = useState({ canGoUp: false, canGoDown: false });

    useEffect(() => {
        function measure() {
            const distance = document.documentElement.scrollHeight - window.innerHeight;
            // How close to an end counts as there. Under half of the way, so that between the two
            // ends there's always at least one button.
            const margin = Math.min(window.innerHeight / 4, distance / 3);
            const scrolls = distance > MIN_DISTANCE;
            const canGoUp = scrolls && window.scrollY > margin;
            const canGoDown = scrolls && distance - window.scrollY > margin;
            setPlace((current) =>
                current.canGoUp === canGoUp && current.canGoDown === canGoDown ? current : { canGoUp, canGoDown });
        }
        // Fires once on observing, then whenever the page gets longer or shorter.
        const observer = new ResizeObserver(measure);
        observer.observe(document.body);
        window.addEventListener("scroll", measure, { passive: true });
        window.addEventListener("resize", measure);
        return () => {
            observer.disconnect();
            window.removeEventListener("scroll", measure);
            window.removeEventListener("resize", measure);
        };
    }, []);

    function jump(top) {
        window.scrollTo({ top, behavior: scrollBehavior() });
    }

    return (
        <div className={styles.jump}>
            {place.canGoUp && (
                <button type="button" onClick={() => jump(0)} aria-label="Go to the top of the page" title="Go to the top">
                    ↑
                </button>
            )}
            {place.canGoDown && (
                <button
                    type="button"
                    onClick={() => jump(document.documentElement.scrollHeight)}
                    aria-label="Go to the bottom of the page"
                    title="Go to the bottom"
                >
                    ↓
                </button>
            )}
        </div>
    );
}
