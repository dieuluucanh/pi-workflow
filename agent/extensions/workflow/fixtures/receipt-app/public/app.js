(() => {
  const byId = (id) => document.getElementById(id);
  const show = (id, visible) => { byId(id).hidden = !visible; };
  const message = (id, text) => { byId(id).textContent = text; };

  async function request(path, options = {}) {
    const response = await fetch(path, {
      ...options,
      headers: { "content-type": "application/json", ...(options.headers || {}) },
    });
    const value = await response.json();
    if (!response.ok) throw new Error(value.code || `HTTP ${response.status}`);
    return value;
  }

  function render(state) {
    show("login-panel", false);
    show("order-panel", true);
    byId("stock").textContent = String(state.stock);
    byId("remaining").textContent = String(state.order.remaining);
    byId("order-status").textContent = state.order.status;
    byId("receipt-count").textContent = String(state.receipts.length);
    byId("history").replaceChildren(...state.history.map((entry) => {
      const item = document.createElement("li");
      item.textContent = `${entry.kind}: ${entry.detail} (${entry.clerk})`;
      return item;
    }));
  }

  byId("login-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      await request("/api/login", {
        method: "POST",
        body: JSON.stringify({ clerk: byId("login-clerk").value, password: byId("login-password").value }),
      });
      render(await request("/api/state"));
      message("login-message", "Logged in");
    } catch (error) {
      message("login-message", error.message);
    }
  });

  byId("receipt-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      render(await request("/api/receipt", {
        method: "POST",
        body: JSON.stringify({ units: Number(byId("receipt-units").value) }),
      }));
      message("action-message", "Receipt recorded");
    } catch (error) {
      message("action-message", error.message);
    }
  });

  byId("shift-note-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      render(await request("/api/shift-note", {
        method: "POST",
        body: JSON.stringify({ text: byId("shift-note").value }),
      }));
      message("action-message", "Next shift informed");
    } catch (error) {
      message("action-message", error.message);
    }
  });

  request("/api/state").then(render).catch(() => {
    show("login-panel", true);
    show("order-panel", false);
  });
})();
