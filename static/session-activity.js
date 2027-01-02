(() => {
    const { activityUrl, sessionAge } = document.currentScript.dataset;
    const logoutForm = document.querySelector(".nav-logout");
    const token = logoutForm?.elements.csrfmiddlewaretoken?.value;
    if (!activityUrl || !token) return;

    const interval = Math.min(30, Number(sessionAge) / 4) * 1000;
    let nextActivity = 0;
    let pending = false;
    let stopped = false;
    const warning = document.getElementById("session-warning");
    warning.querySelector("button").onclick = () => { warning.hidden = true; };

    async function recordActivity(event) {
        if (!event.isTrusted || document.hidden || stopped || pending || Date.now() < nextActivity) return;
        pending = true;
        nextActivity = Date.now() + interval;
        try {
            const response = await fetch(activityUrl, {
                method: "POST",
                credentials: "same-origin",
                headers: { "X-CSRFToken": token },
                keepalive: true,
            });
            if ([401, 403, 405].includes(response.status)) {
                stopped = true;
                const requestId = response.headers.get("X-DataCanvas-Request-ID");
                const problem = response.status === 405
                    ? "Session renewal was blocked (HTTP 405). Save your work and contact your administrator."
                    : "Your sign-in may have expired. Copy unsaved edits before reloading this page.";
                warning.querySelector("span").textContent = problem + (requestId ? " Request ID " + requestId : "");
                warning.hidden = false;
            }
        } finally {
            pending = false;
        }
    }

    for (const event of ["pointerdown", "keydown", "input", "wheel"]) {
        document.addEventListener(event, (activity) => {
            if (logoutForm.contains(activity.target)) return;
            recordActivity(activity).catch(() => {});
        }, { capture: true, passive: true });
    }
})();
