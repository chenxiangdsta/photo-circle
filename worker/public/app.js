// Photo Circle frontend. Plain JS, hash router, JSON API.
// Aiyo, vanilla JS again. User data ONLY via textContent, never innerHTML, else got XSS, confirm kena.
(() => {
  const app = document.getElementById("app");
  const nav = document.getElementById("nav");
  const toastEl = document.getElementById("toast");
  let me = null;

  // ---------- helpers ----------
  function el(tag, props = {}, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k === "class") n.className = v;
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v);
    }
    for (const k of kids) n.append(k);
    return n;
  }

  async function api(path, opts = {}) {
    const init = { method: opts.method || "GET", headers: {} };
    if (opts.json) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(opts.json);
    }
    if (opts.form) init.body = opts.form;
    const res = await fetch(path, init);
    let data = {};
    try { data = await res.json(); } catch (_) { /* image or empty, fine */ }
    if (!res.ok) {
      if (res.status === 401 && me) { me = null; go("#/login"); }
      // Aiyo, attach the status la, otherwise how the views know 404 or 500? Network fail has no status one.
      const e = new Error(data.error || "Something wrong lah");
      e.status = res.status;
      throw e;
    }
    return data;
  }

  let toastTimer;
  function toast(msg) {
    toastEl.textContent = msg;
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("show"), 2500);
  }

  const COLORS = ["#e1306c", "#f56040", "#833ab4", "#0095f6", "#2ea44f", "#c13584", "#fd8d32", "#5851db"];
  function avatar(name) {
    let h = 0;
    for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    const a = el("div", { class: "avatar" }, name[0].toUpperCase());
    a.style.background = COLORS[h % COLORS.length];
    return a;
  }

  function ago(ts) {
    const s = Math.max(0, Math.floor(Date.now() / 1000) - ts);
    if (s < 60) return "just now";
    if (s < 3600) return Math.floor(s / 60) + "m";
    if (s < 86400) return Math.floor(s / 3600) + "h";
    if (s < 604800) return Math.floor(s / 86400) + "d";
    return new Date(ts * 1000).toLocaleDateString();
  }

  function go(hash) { if (location.hash === hash) render(); else location.hash = hash; }

  // ---------- views ----------
  function authView(mode) {
    const isLogin = mode === "login";
    const user = el("input", { type: "text", id: "u", autocomplete: "username", maxlength: "20" });
    const pass = el("input", { type: "password", id: "p", autocomplete: isLogin ? "current-password" : "new-password" });
    const err = el("div", { class: "err" });
    const btn = el("button", { class: "primary", type: "submit" }, isLogin ? "Log in" : "Sign up");
    // Signup needs the shared invite code, so strangers cannot fill the demo up.
    const invite = isLogin ? null : el("input", { type: "text", id: "i", autocomplete: "off", maxlength: "100" });
    const form = el("form", {},
      el("label", { for: "u" }, "Username"), user,
      el("label", { for: "p" }, isLogin ? "Password" : "Password (at least 8 characters)"), pass,
      ...(isLogin ? [] : [el("label", { for: "i" }, "Invite code"), invite]),
      err, btn);
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      err.textContent = "";
      btn.disabled = true;
      try {
        me = await api(isLogin ? "/api/login" : "/api/register", { method: "POST", json: { username: user.value, password: pass.value, invite: invite ? invite.value : undefined } });
        go("#/");
      } catch (ex) {
        err.textContent = ex.message;
      } finally { btn.disabled = false; }
    });
    const other = isLogin
      ? el("div", { class: "switch" }, "No account? ", el("a", { href: "#/register" }, "Sign up"))
      : el("div", { class: "switch" }, "Have an account? ", el("a", { href: "#/login" }, "Log in"));
    app.replaceChildren(
      el("div", { class: "panel" },
        el("h1", { class: "center" }, "Photo Circle"),
        el("p", { class: "muted center" }, "Share photos with your friends only."),
        form, other));
  }

  function postCard(p, onDelete) {
    const head = el("div", { class: "post-head" }, avatar(p.username),
      el("div", {}, el("a", { class: "who", href: "#/user/" + p.username }, p.username), el("span", { class: "when" }, "· " + ago(p.created_at))),
      el("div", { class: "spacer" }),
      el("span", { class: "badge" }, p.visibility === "everyone" ? "Everyone" : "Friends"));
    if (p.user_id === me.id) {
      head.append(el("button", {
        class: "small red", type: "button",
        onclick: async () => {
          if (!confirm("Delete this post?")) return;
          try { await api("/api/posts/" + p.id, { method: "DELETE" }); onDelete(); toast("Post deleted"); }
          catch (ex) { toast(ex.message); }
        },
      }, "Delete"));
    }
    const img = el("img", { src: p.image, alt: "Photo by " + p.username, loading: "lazy" });
    const card = el("article", { class: "post" }, head, img);
    if (p.caption) card.append(el("div", { class: "caption" }, el("a", { href: "#/user/" + p.username }, el("b", {}, p.username)), p.caption));
    return card;
  }

  // Inline error state for a failed first load. Toast gone after 2.5s then page blank, siao ah?
  // 404 = nothing to retry, just say not found. Anything else (offline, 500) = Try again button.
  function errorState(ex, retry, notFoundMsg) {
    if (ex.status === 404 && notFoundMsg) {
      return el("div", { class: "empty" }, el("p", {}, notFoundMsg),
        el("p", {}, el("a", { href: "#/", style: "color:#0095f6" }, "Back to home")));
    }
    return el("div", { class: "empty" },
      el("p", { class: "err" }, "Couldn't load this one lah. " + (ex.message || "")),
      el("button", { class: "small blue", type: "button", onclick: retry }, "Try again"));
  }

  // One view for both Home (own + friends) and Explore (public posts by others).
  // headerFn(firstResponse) optionally builds a header above the list (used by profile pages).
  async function feedView(endpoint, emptyNode, headerFn, notFoundMsg) {
    const list = el("div");
    const top = el("div");
    const moreBtn = el("button", { class: "small", type: "button" }, "Load more");
    moreBtn.hidden = true;
    app.replaceChildren(top, list, el("div", { class: "center" }, moreBtn));
    let cursor = 0;
    let loading = false; // aiyo, issue #3: two clicks = two requests for the SAME page. Guard lah.
    const seen = new Set(); // post ids already on screen, last defence so nobody gets shown twice
    async function load() {
      if (loading) return; // one request at a time, second click can go and sit down
      loading = true;
      moreBtn.disabled = true;
      try {
        const d = await api(endpoint + (cursor ? "?before=" + cursor : ""));
        if (headerFn && !cursor) top.replaceChildren(headerFn(d));
        for (const p of d.posts) {
          cursor = p.id;
          if (seen.has(p.id)) continue; // already got this one, skip la
          seen.add(p.id);
          const card = postCard(p, () => card.remove());
          list.append(card);
        }
        moreBtn.hidden = !d.more;
        if (!list.children.length) list.append(emptyNode());
      } finally {
        // must always recover, even when the request kena error, else button dead forever
        loading = false;
        moreBtn.disabled = false;
      }
    }
    moreBtn.addEventListener("click", () => load().catch((e) => toast(e.message))); // fail here = toast only, old posts stay
    // First page: show inline error + retry instead of blank page. Wah so much work for one blank page.
    async function firstLoad() {
      list.replaceChildren(); // clear the old error box first, else it sit there beside the posts
      try { await load(); }
      catch (ex) {
        if (ex.status === 401) return; // api() already sending to login, don't paint over
        list.replaceChildren(errorState(ex, firstLoad, notFoundMsg));
      }
    }
    await firstLoad();
  }

  const homeView = () => feedView("/api/feed", () => el("div", { class: "empty" },
    el("p", {}, "Nothing here yet."),
    el("p", {}, "Add some ", el("a", { href: "#/friends", style: "color:#0095f6" }, "friends"), " or ",
      el("a", { href: "#/post", style: "color:#0095f6" }, "post a photo"), ".")));

  function profileView(name) {
    const rerender = () => go(location.hash);
    const act = async (path, body, msg) => {
      try { await api(path, { method: "POST", json: body }); toast(msg); rerender(); }
      catch (ex) { toast(ex.message); }
    };
    const header = (d) => {
      const u = d.user;
      const b = (label, cls, fn) => el("button", { class: "small " + cls, type: "button", onclick: fn }, label);
      let action;
      if (u.relation === "self") action = el("span", { class: "muted" }, "This is you");
      else if (u.relation === "none") action = b("Add friend", "blue", () => act("/api/friends/request", { username: u.username }, "Request sent"));
      else if (u.relation === "sent") action = b("Cancel request", "", () => act("/api/friends/remove", { user_id: u.id }, "Cancelled"));
      else if (u.relation === "incoming") action = b("Accept request", "blue", () => act("/api/friends/accept", { user_id: u.id }, "Friend added"));
      else action = b("Unfriend", "red", () => {
        if (confirm("Unfriend " + u.username + "? You will stop seeing each other's photos.")) act("/api/friends/remove", { user_id: u.id }, "Unfriended");
      });
      const sees = u.relation === "self" || u.relation === "friend" ? "all posts" : "public posts only";
      const a = avatar(u.username);
      a.classList.add("big");
      return el("div", { class: "profile" }, a,
        el("div", {}, el("div", { class: "pname" }, u.username), el("div", { class: "muted" }, "Showing " + sees), el("div", { style: "margin-top:6px" }, action)));
    };
    return feedView("/api/profile/" + encodeURIComponent(name), () => el("div", { class: "empty" },
      el("p", {}, "No posts you can see yet.")), header, "User not found.");
  }

  const exploreView = () => feedView("/api/explore", () => el("div", { class: "empty" },
    el("p", {}, "No public photos from other people yet.")));

  const MAX_UPLOAD = 1_400_000; // server limit is 1.5 MB, leave a bit of room

  // Resize to max 1600 px on the long side and re-encode as JPEG. Re-encoding drops EXIF metadata.
  async function shrink(file) {
    let bmp;
    try { bmp = await createImageBitmap(file); } // also applies the photo's rotation
    catch (_) { throw new Error("Couldn't read that photo. Try a JPEG or PNG."); }
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const w = Math.max(1, Math.round(bmp.width * scale)), h = Math.max(1, Math.round(bmp.height * scale));
    const c = document.createElement("canvas");
    c.width = w; c.height = h;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, w, h); // white behind transparent PNGs
    ctx.drawImage(bmp, 0, 0, w, h);
    if (bmp.close) bmp.close();
    for (const q of [0.85, 0.7, 0.55, 0.4]) {
      const blob = await new Promise((r) => c.toBlob(r, "image/jpeg", q));
      if (blob && blob.size <= MAX_UPLOAD) return blob;
    }
    throw new Error("Photo is still too big after shrinking. Try another one.");
  }

  function postView() {
    const file = el("input", { type: "file", id: "f", accept: "image/jpeg,image/png,image/webp" });
    const prev = el("img", { class: "preview", alt: "Preview" });
    prev.hidden = true;
    const cap = el("textarea", { id: "c", maxlength: "300", placeholder: "Write a caption..." });
    const err = el("div", { class: "err" });
    const btn = el("button", { class: "primary", type: "submit" }, "Share");
    file.addEventListener("change", () => {
      const f = file.files[0];
      if (prev.src.startsWith("blob:")) URL.revokeObjectURL(prev.src);
      if (f) { prev.src = URL.createObjectURL(f); prev.hidden = false; } else prev.hidden = true;
    });
    // Radio choice. Default friends, safer one. Must pick on purpose to go public.
    const radio = (val, title, hint, checked) => el("label", {},
      el("input", Object.assign({ type: "radio", name: "vis", value: val }, checked ? { checked: "" } : {})),
      title, el("small", {}, hint));
    const choice = el("div", { class: "choice" },
      radio("friends", "Friends", "Only you and your friends", true),
      radio("everyone", "Everyone", "Any logged-in user", false));
    const form = el("form", {}, el("label", { for: "f" }, "Photo (JPEG, PNG or WebP). Resized to 1600 px and location data removed before upload."), file, prev,
      el("label", { for: "c" }, "Caption (optional)"), cap,
      el("label", {}, "Who can see this?"), choice, err, btn);
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      err.textContent = "";
      const f = file.files[0];
      if (!f) { err.textContent = "Pick an image first"; return; }
      if (!["image/jpeg", "image/png", "image/webp"].includes(f.type)) { err.textContent = "Only JPEG, PNG or WebP"; return; }
      if (f.size > 25 * 1024 * 1024) { err.textContent = "That file is huge lah. Pick one under 25 MB."; return; }
      btn.disabled = true;
      try {
        // Redrawing on a canvas throws away EXIF (GPS location, camera info) and shrinks the photo.
        const clean = await shrink(f);
        const fd = new FormData();
        fd.append("image", clean, "photo.jpg");
        fd.append("caption", cap.value);
        fd.append("visibility", form.querySelector("input[name=vis]:checked").value);
        await api("/api/posts", { method: "POST", form: fd });
        toast("Posted!"); go("#/");
      }
      catch (ex) { err.textContent = ex.message; }
      finally { btn.disabled = false; }
    });
    app.replaceChildren(el("div", { class: "panel" }, el("h2", { style: "margin-top:0" }, "New post"), form));
  }

  async function friendsView() {
    const results = el("div");
    const lists = el("div");
    const q = el("input", { type: "text", placeholder: "Search username (3+ letters)", "aria-label": "Search username", maxlength: "20" });
    const err = el("div", { class: "err" });
    const searchForm = el("form", { class: "search" }, q, el("button", { class: "small blue", type: "submit" }, "Search"));

    function person(u, ...buttons) {
      return el("div", { class: "row" }, avatar(u.username), el("a", { class: "who", href: "#/user/" + u.username }, u.username), el("div", { class: "btns" }, ...buttons));
    }
    async function act(path, body, msg) {
      try { await api(path, { method: "POST", json: body }); toast(msg); await refresh(); if (q.value.trim().length >= 3) await search(); }
      catch (ex) { toast(ex.message); }
    }
    const btn = (label, cls, fn) => el("button", { class: "small " + cls, type: "button", onclick: fn }, label);

    async function refresh() {
      const d = await api("/api/friends");
      const parts = [];
      parts.push(el("h2", {}, `Requests for you (${d.incoming.length})`));
      if (!d.incoming.length) parts.push(el("p", { class: "muted" }, "None."));
      for (const u of d.incoming) parts.push(person(u,
        btn("Accept", "blue", () => act("/api/friends/accept", { user_id: u.id }, "Friend added")),
        btn("Decline", "", () => act("/api/friends/decline", { user_id: u.id }, "Declined"))));
      parts.push(el("h2", {}, `Sent requests (${d.sent.length})`));
      if (!d.sent.length) parts.push(el("p", { class: "muted" }, "None."));
      for (const u of d.sent) parts.push(person(u, btn("Cancel", "", () => act("/api/friends/remove", { user_id: u.id }, "Cancelled"))));
      parts.push(el("h2", {}, `Friends (${d.friends.length})`));
      if (!d.friends.length) parts.push(el("p", { class: "muted" }, "No friends yet. Search above."));
      for (const u of d.friends) parts.push(person(u, btn("Unfriend", "red", () => {
        if (confirm("Unfriend " + u.username + "? You will stop seeing each other's photos.")) act("/api/friends/remove", { user_id: u.id }, "Unfriended");
      })));
      lists.replaceChildren(...parts);
    }

    async function search() {
      err.textContent = "";
      const term = q.value.trim();
      if (term.length < 3) { results.replaceChildren(); err.textContent = "Type at least 3 characters"; return; }
      try {
        const d = await api("/api/users/search?q=" + encodeURIComponent(term));
        if (!d.users.length) { results.replaceChildren(el("p", { class: "muted" }, "No one found.")); return; }
        results.replaceChildren(...d.users.map((u) => {
          let action;
          if (u.relation === "none") action = btn("Add friend", "blue", () => act("/api/friends/request", { username: u.username }, "Request sent"));
          else if (u.relation === "incoming") action = btn("Accept", "blue", () => act("/api/friends/accept", { user_id: u.id }, "Friend added"));
          else action = el("span", { class: "muted" }, u.relation === "friend" ? "Friends" : "Requested");
          return person(u, action);
        }));
      } catch (ex) { err.textContent = ex.message; }
    }
    searchForm.addEventListener("submit", (e) => { e.preventDefault(); search(); });

    app.replaceChildren(el("h2", { style: "margin-top:0" }, "Find people"), searchForm, err, results, lists);
    async function firstRefresh() {
      try { await refresh(); }
      catch (ex) {
        if (ex.status === 401) return; // going to login already
        lists.replaceChildren(errorState(ex, firstRefresh));
      }
    }
    await firstRefresh();
  }

  // ---------- router ----------
  async function render() {
    const route = location.hash.replace(/^#\/?/, "") || "";
    if (me === null) {
      try { me = await api("/api/me"); } catch (_) { me = null; }
    }
    if (!me) {
      nav.hidden = true;
      return authView(route === "register" ? "register" : "login");
    }
    if (route === "login" || route === "register") return go("#/");
    nav.hidden = false;
    const name = ["friends", "post", "explore"].includes(route) ? route : "home";
    nav.querySelectorAll("a[data-r]").forEach((a) => {
      a.classList.toggle("on", a.dataset.r === name);
      // screen reader also need to know which page lah, not only colour
      if (a.dataset.r === name) a.setAttribute("aria-current", "page");
      else a.removeAttribute("aria-current");
    });
    try {
      const um = route.match(/^user\/([A-Za-z0-9_]{3,20})$/);
      if (um) { nav.querySelectorAll("a[data-r]").forEach((a) => { a.classList.remove("on"); a.removeAttribute("aria-current"); }); await profileView(um[1]); return; }
      if (name === "friends") await friendsView();
      else if (name === "post") postView();
      else if (name === "explore") await exploreView();
      else await homeView();
    } catch (ex) { toast(ex.message); }
  }

  document.getElementById("logout").addEventListener("click", async () => {
    try { await api("/api/logout", { method: "POST", json: {} }); } catch (_) { /* whatever */ }
    me = null;
    go("#/login");
  });
  window.addEventListener("hashchange", render);
  render();
})();
