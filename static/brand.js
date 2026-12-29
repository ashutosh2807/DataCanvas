/* QueryCanvas · brand layer (v1)
   Progressive enhancement only: reveals and small touches. Every feature
   degrades gracefully — the page is fully usable without this script. */
(() => {
    "use strict";

    const root = document.documentElement;
    root.classList.add("js");

    /* Current year in the footer */
    document.querySelectorAll("[data-year]").forEach((node) => {
        node.textContent = String(new Date().getFullYear());
    });

    const reducedMotion =
        window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;

    /* Scroll reveal: fade sections up as they enter the viewport. */
    const revealTargets = [...document.querySelectorAll(
        ".landing-stats .stat-card, .steps-grid .step-card, .feature-row > div, .dialect-chip, .cta-inner, .phase-capabilities li, .landing-section-head"
    )];
    revealTargets.forEach((node) => node.classList.add("reveal"));

    if ("IntersectionObserver" in window && !reducedMotion) {
        const stagger = new Map();
        const observer = new IntersectionObserver((entries) => {
            for (const entry of entries) {
                if (!entry.isIntersecting) continue;
                const node = entry.target;
                const parent = node.parentElement;
                let delay = 0;
                if (parent) {
                    const seen = stagger.get(parent) ?? 0;
                    delay = Math.min(seen * 0.08, 0.32);
                    stagger.set(parent, seen + 1);
                }
                node.style.transitionDelay = `${delay}s`;
                node.classList.add("in");
                observer.unobserve(node);
            }
        }, { rootMargin: "0px 0px -8% 0px", threshold: 0.08 });

        revealTargets.forEach((node) => observer.observe(node));
    } else {
        revealTargets.forEach((node) => node.classList.add("in"));
    }

    /* Hero entrance: fade the copy and visual in on load. */
    if (!reducedMotion) {
        const heroCopy = document.querySelector(".hero-copy");
        const heroVisual = document.querySelector(".hero-visual");
        [heroCopy, heroVisual].forEach((node, index) => {
            if (!node) return;
            node.style.opacity = "0";
            node.style.transform = "translateY(18px)";
            node.style.transition = `opacity .8s cubic-bezier(.22,.8,.26,1) ${index * 0.12}s, transform .8s cubic-bezier(.22,.8,.26,1) ${index * 0.12}s`;
            requestAnimationFrame(() => requestAnimationFrame(() => {
                node.style.opacity = "1";
                node.style.transform = "translateY(0)";
            }));
        });
    }
})();
