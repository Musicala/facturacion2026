'use strict';

const LS = { url: "musicala_billing_url", token: "musicala_auth_token" };
const DEFAULT_URL =
  "https://script.google.com/macros/s/AKfycbw_6aC9Oxn8y9ZLwj3-uwOTA-3vX81xDsbKNHThWnv1L8r9-73iR2Jfuqt2bNW4L33w/exec";

/* =============================================================================
  CLIENTES (TSV público)
  - Documento principal: Col C (idx 2)
  - Fallback documento: Col BA (idx 52)
  - Nombre: Col AZ (idx 51)
  - Dirección: Col G (idx 6)
  - Correo: Col H (idx 7)
  - Teléfonos: Col J/K (idx 9/10)
============================================================================= */
const CLIENTS = {
  TSV_URL:
    "https://docs.google.com/spreadsheets/d/e/2PACX-1vQQO-CBQoN1QZ4GFExJWmPz6YNLO6rhaIsWBv-Whlu9okpZRpcxfUtLYeAMKaiNOQJrrf3Vcwhk32kZ/pub?gid=2130299316&single=true&output=tsv",
  CACHE_KEY: "musicala_clients_tsv_cache_v3",
  CACHE_TTL_MS: 12 * 60 * 60 * 1000,
  db: null,
  index: null,
  loadedAt: 0,
};

const state = {
  pendientes: [],
  facturadas: [],
  nover: [],
  ingresos: [],
  selected: new Set(),
  byMk: new Map(),
};

const matchesState = { presetId: "", list: [] };

const $ = (s) => document.querySelector(s);
const $$ = (s) => Array.from(document.querySelectorAll(s));
const norm = (v) => (v ?? "").toString().trim();
const low = (v) => norm(v).toLowerCase();

function toast(msg) {
  const t = $("#toast");
  if (!t) return;
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove("show"), 1900);
}

function getCfg() {
  return {
    url: norm(localStorage.getItem(LS.url)) || DEFAULT_URL,
    token: norm(localStorage.getItem(LS.token)) || "",
  };
}
function setCfg({ url, token }) {
  if (url) localStorage.setItem(LS.url, url);
  if (token !== undefined) localStorage.setItem(LS.token, token);
}
function requireCfg() {
  const c = getCfg();
  if (!c.url) throw new Error("Falta WebApp URL.");
  if (!c.token) throw new Error("Falta token.");
  return c;
}

async function fetchJsonSafe(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch (_) {
    console.error("Respuesta cruda (no JSON):", text.slice(0, 800));
    throw new Error("Respuesta inválida del servidor (no es JSON).");
  }
}

async function apiGet(action, params = {}) {
  const c = requireCfg();
  const u = new URL(c.url);
  u.searchParams.set("action", action);
  u.searchParams.set("token", c.token);
  Object.entries(params).forEach(([k, v]) => {
    if (v === undefined || v === null) return;
    const s = String(v).trim();
    if (s) u.searchParams.set(k, s);
  });

  const r = await fetch(u.toString(), { method: "GET" });
  const j = await fetchJsonSafe(r);
  if (!j.ok) throw new Error(j.error || "Error API");
  return j.data;
}

async function apiPost(action, body = {}) {
  const c = requireCfg();
  const u = new URL(c.url);
  u.searchParams.set("action", action);
  u.searchParams.set("token", c.token);

  const r = await fetch(u.toString(), {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" }, // evita preflight
    body: JSON.stringify({ ...body, token: c.token }),
  });

  const j = await fetchJsonSafe(r);
  if (!j.ok) throw new Error(j.error || "Error API");
  return j.data;
}

// ---------- formatting ----------
function money(v) {
  if (v === null || v === undefined || v === "") return "";
  const n = Number(v);
  return Number.isFinite(n) ? n.toLocaleString("es-CO") : String(v);
}
function labelIns(it) {
  return norm(it?.inscripcion) || norm(it?.inscripcion1) || "—";
}

// ---------- clientes helpers ----------
function digitsOnly_(s) {
  return norm(s).replace(/[^\d]/g, "");
}
function setClientStatus_(msg) {
  const el = $("#cStatus");
  if (el) el.textContent = msg || "—";
}
function parseTsv_(tsvText) {
  const lines = String(tsvText || "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .filter((l) => l.trim().length);

  const out = [];
  for (const line of lines) {
    const cols = line.split("\t");
    const docC = digitsOnly_(cols[2] ?? "");
    const docBA = digitsOnly_(cols[52] ?? "");
    const doc = docC || docBA;
    if (!doc) continue;

    out.push({
      doc,
      docC,
      docBA,
      name: norm(cols[51] ?? ""),
      dir: norm(cols[6] ?? ""),
      mail: norm(cols[7] ?? ""),
      tel1: norm(cols[9] ?? ""),
      tel2: norm(cols[10] ?? ""),
    });
  }
  return out;
}
function buildClientsIndex_(db) {
  const idx = new Map();
  for (const r of db || []) {
    const a = digitsOnly_(r.docC);
    const b = digitsOnly_(r.docBA);
    const p = digitsOnly_(r.doc);

    if (p) idx.set(p, r);
    if (b && !idx.has(b)) idx.set(b, r);
    if (a) idx.set(a, r);
  }
  return idx;
}
async function fetchClientsDb_(force = false) {
  const now = Date.now();
  if (!force && CLIENTS.db && now - CLIENTS.loadedAt < CLIENTS.CACHE_TTL_MS) return CLIENTS.db;

  // local cache
  try {
    const raw = localStorage.getItem(CLIENTS.CACHE_KEY);
    if (!force && raw) {
      const obj = JSON.parse(raw);
      if (obj?.db && obj?.loadedAt && now - obj.loadedAt < CLIENTS.CACHE_TTL_MS) {
        CLIENTS.db = obj.db;
        CLIENTS.index = buildClientsIndex_(CLIENTS.db);
        CLIENTS.loadedAt = obj.loadedAt;
        return CLIENTS.db;
      }
    }
  } catch (_) {}

  setClientStatus_("Cargando TSV… 🧾");
  const r = await fetch(CLIENTS.TSV_URL);
  if (!r.ok) throw new Error("No se pudo leer el TSV de clientes.");
  const txt = await r.text();

  const db = parseTsv_(txt);
  CLIENTS.db = db;
  CLIENTS.index = buildClientsIndex_(db);
  CLIENTS.loadedAt = now;

  try {
    localStorage.setItem(CLIENTS.CACHE_KEY, JSON.stringify({ db, loadedAt: now }));
  } catch (_) {}

  setClientStatus_(`Listo. Registros: ${db.length.toLocaleString("es-CO")} ✅`);
  return db;
}
function findClientByDoc_(doc) {
  const target = digitsOnly_(doc);
  if (!target) return null;
  const idx = CLIENTS.index || new Map();
  const hit = idx.get(target);
  if (hit) return hit;

  const db = CLIENTS.db || [];
  return (
    db.find((x) => digitsOnly_(x.docC) === target || digitsOnly_(x.docBA) === target) ||
    db.find(
      (x) =>
        digitsOnly_(x.docC).endsWith(target) ||
        digitsOnly_(x.docBA).endsWith(target) ||
        target.endsWith(digitsOnly_(x.docC)) ||
        target.endsWith(digitsOnly_(x.docBA))
    ) ||
    null
  );
}
function fillClientCard_(c) {
  const set = (id, val) => {
    const el = $(id);
    if (el) el.textContent = val || "—";
  };
  set("#cDoc", c?.doc || "");
  set("#cName", c?.name || "");
  set("#cDir", c?.dir || "");
  set("#cMail", c?.mail || "");
  set("#cTel1", c?.tel1 || "");
  set("#cTel2", c?.tel2 || "");
}
function openClientDialog(prefillDoc = "") {
  const dlg = $("#dlgCliente");
  if (!dlg) return toast("No existe #dlgCliente en el HTML.");
  const inDoc = $("#cDocInput");
  if (inDoc) inDoc.value = norm(prefillDoc);
  fillClientCard_(null);
  setClientStatus_("—");
  dlg.showModal?.();
  setTimeout(() => inDoc?.focus?.(), 30);
}
async function runClientSearch_() {
  const doc = norm($("#cDocInput")?.value);
  if (!doc) return setClientStatus_("Escribe un documento primero 🙂");
  const btn = $("#btnFindClient");
  if (btn) btn.disabled = true;
  try {
    await fetchClientsDb_();
    const hit = findClientByDoc_(doc);
    if (!hit) {
      fillClientCard_(null);
      setClientStatus_("No encontrado 😵‍💫");
      return toast("Cliente no encontrado");
    }
    fillClientCard_(hit);
    setClientStatus_("Encontrado ✅");
    toast("Ficha lista ✅");
  } catch (e) {
    console.error(e);
    setClientStatus_(e.message || String(e));
    toast(e.message || String(e));
  } finally {
    if (btn) btn.disabled = false;
  }
}
async function copyClient_() {
  const doc = norm($("#cDoc")?.textContent);
  if (!doc || doc === "—") return toast("No hay ficha para copiar.");
  const txt = [
    "CLIENTE · Musicala",
    `Documento: ${norm($("#cDoc")?.textContent)}`,
    `Nombre: ${norm($("#cName")?.textContent)}`,
    `Dirección: ${norm($("#cDir")?.textContent)}`,
    `Correo: ${norm($("#cMail")?.textContent)}`,
    `Teléfono: ${norm($("#cTel1")?.textContent)}`,
    `Teléfono 2: ${norm($("#cTel2")?.textContent)}`,
  ].join("\n");

  try {
    await navigator.clipboard.writeText(txt);
    toast("Ficha copiada ✅");
  } catch (_) {
    const ta = document.createElement("textarea");
    ta.value = txt;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    document.body.removeChild(ta);
    toast("Ficha copiada ✅");
  }
}

// ---------- detail ----------
function fmtServices(services) {
  if (!Array.isArray(services)) return [];
  return services
    .map((s) => ({ usuario: norm(s.usuario), servicio: norm(s.servicio), precio: s.precio }))
    .filter((s) => s.usuario || s.servicio || (s.precio ?? "") !== "");
}

function openDetail(item) {
  const dlg = $("#dlgDetail");
  if (!dlg) return;

  $("#detailSub").textContent = [norm(item.fecha) || "—", norm(item.fevm) ? `FEVM: ${norm(item.fevm)}` : "Sin FEVM"].join(" · ");
  $("#dIns").textContent = labelIns(item);
  $("#dDoc").textContent = norm(item.documento) || "—";
  $("#dTot").textContent = money(item.total) || "—";
  $("#dMed").textContent = norm(item.medio) || "—";
  $("#dRec").textContent = money(item.recargo) || "—";
  $("#dDes").textContent = money(item.descuentos) || "—";
  $("#dMK").textContent = norm(item.matchKey) || "—";

  const tbody = $("#tblServicios tbody");
  const empty = $("#emptyServicios");
  if (tbody) {
    tbody.innerHTML = "";
    const sv = fmtServices(item.servicios);
    if (empty) empty.hidden = sv.length !== 0;
    sv.forEach((s) => {
      const tr = document.createElement("tr");
      tr.innerHTML = `<td>${s.usuario || "—"}</td><td>${s.servicio || "—"}</td><td>${money(s.precio) || ""}</td>`;
      tbody.appendChild(tr);
    });
  }

  // datos cliente desde detalle
  $("#btnClientFromDetail").onclick = () => {
    openClientDialog(norm(item.documento));
    setTimeout(() => norm($("#cDocInput")?.value) && runClientSearch_(), 60);
  };

  // guardar factura desde detalle
  const inputFevm = $("#detailFEVM");
  const btnSave = $("#btnSaveFEVM");
  if (inputFevm) inputFevm.value = item.fevm || "";
  if (btnSave) btnSave.textContent = item.fevm ? "Actualizar factura" : "Guardar factura";

  btnSave.onclick = async () => {
    const fevm = norm(inputFevm?.value);
    if (!fevm) return toast("Escribe el número de factura.");
    btnSave.disabled = true;
    try {
      await apiPost("set_invoice", { matchKeys: [item.matchKey], facturaNo: fevm });
      toast("Factura guardada ✅");
      dlg.close();
      await refresh();
    } catch (e) {
      console.error(e);
      toast(e.message || String(e));
    } finally {
      btnSave.disabled = false;
    }
  };

  // copiar resumen
  $("#btnCopyDetail").onclick = async () => {
    const sv = fmtServices(item.servicios);
    const lines = [
      "FACTURACIÓN · Musicala",
      norm(item.fevm) ? `FEVM: ${norm(item.fevm)}` : "",
      `Fecha: ${norm(item.fecha) || "—"}`,
      `Inscripción: ${labelIns(item)}`,
      norm(item.documento) ? `Documento: ${norm(item.documento)}` : "",
      `Total: ${money(item.total) || "—"}`,
      `Medio: ${norm(item.medio) || "—"}`,
      `MatchKey: ${norm(item.matchKey) || "—"}`,
    ].filter(Boolean);

    if (sv.length) {
      lines.push("--- Servicios ---");
      sv.forEach((x, i) => {
        lines.push(`${i + 1}) ${(x.usuario ? x.usuario + " · " : "")}${x.servicio}${x.precio ? " · " + money(x.precio) : ""}`);
      });
    }

    const txt = lines.join("\n");
    try {
      await navigator.clipboard.writeText(txt);
      toast("Resumen copiado ✅");
    } catch (_) {
      const ta = document.createElement("textarea");
      ta.value = txt;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      toast("Resumen copiado ✅");
    }
  };

  dlg.showModal();
}

// ---------- render ----------
function setKpis() {
  $("#kpiPend").textContent = state.pendientes.length;
  $("#kpiFact").textContent = state.facturadas.length;
  $("#kpiNoVer").textContent = state.nover.length;
  $("#kpiIng").textContent = state.ingresos.length;
  $("#kpiSel").textContent = state.selected.size;
}

function fillMedios() {
  const sel = $("#fMedio");
  if (!sel) return;
  const cur = sel.value;
  sel.innerHTML = `<option value="">Todos los medios</option>`;
  const set = new Set();
  state.pendientes.forEach((it) => norm(it.medio) && set.add(norm(it.medio)));
  Array.from(set)
    .sort((a, b) => a.localeCompare(b))
    .forEach((m) => {
      const o = document.createElement("option");
      o.value = m;
      o.textContent = m;
      sel.appendChild(o);
    });
  sel.value = cur || "";
}

function renderPendientes() {
  const tbody = $("#tblPend tbody");
  tbody.innerHTML = "";
  const q = low($("#qPend")?.value);
  const medio = norm($("#fMedio")?.value);

  let rows = state.pendientes.slice();
  if (medio) rows = rows.filter((r) => norm(r.medio) === medio);
  if (q) {
    rows = rows.filter(
      (r) =>
        low(r.matchKey).includes(q) ||
        low(r.medio).includes(q) ||
        low(r.inscripcion).includes(q) ||
        low(r.inscripcion1).includes(q) ||
        low(r.documento).includes(q) ||
        low(r.fevm).includes(q)
    );
  }

  $("#emptyPend").hidden = rows.length !== 0;

  rows.forEach((it) => {
    const tr = document.createElement("tr");
    tr.setAttribute("data-mk", it.matchKey);
    const checked = state.selected.has(it.matchKey);
    tr.innerHTML = `
      <td style="text-align:center;"><input type="checkbox" data-mk="${it.matchKey}" ${checked ? "checked" : ""}></td>
      <td>${norm(it.fecha)}</td>
      <td>${labelIns(it)}</td>
      <td>${money(it.total)}</td>
      <td>${norm(it.medio)}</td>
      <td>${norm(it.documento) || ""}</td>
      <td><code>${norm(it.matchKey)}</code></td>
    `;
    tbody.appendChild(tr);
  });

  tbody.querySelectorAll('input[type="checkbox"][data-mk]').forEach((ch) => {
    ch.addEventListener("change", (e) => {
      const mk = e.target.getAttribute("data-mk");
      if (e.target.checked) state.selected.add(mk);
      else state.selected.delete(mk);
      setKpis();
    });
  });
}

function renderFacturadas() {
  const tbody = $("#tblFact tbody");
  tbody.innerHTML = "";
  const q = low($("#qFact")?.value);
  let rows = state.facturadas.slice();
  if (q) {
    rows = rows.filter(
      (r) =>
        low(r.fevm).includes(q) ||
        low(r.matchKey).includes(q) ||
        low(r.inscripcion).includes(q) ||
        low(r.inscripcion1).includes(q) ||
        low(r.documento).includes(q)
    );
  }
  $("#emptyFact").hidden = rows.length !== 0;
  rows.forEach((it) => {
    const tr = document.createElement("tr");
    tr.setAttribute("data-mk", it.matchKey);
    tr.innerHTML = `
      <td>${norm(it.fecha)}</td><td>${labelIns(it)}</td><td>${money(it.total)}</td>
      <td>${norm(it.medio)}</td><td>${norm(it.documento) || ""}</td>
      <td><code>${norm(it.matchKey)}</code></td><td>${norm(it.fevm)}</td>`;
    tbody.appendChild(tr);
  });
}

function renderNoVer() {
  const tbody = $("#tblNoVer tbody");
  tbody.innerHTML = "";
  const q = low($("#qNoVer")?.value);
  let rows = state.nover.slice();
  if (q) {
    rows = rows.filter(
      (r) =>
        low(r.matchKey).includes(q) ||
        low(r.medio).includes(q) ||
        low(r.inscripcion).includes(q) ||
        low(r.inscripcion1).includes(q) ||
        low(r.documento).includes(q)
    );
  }
  $("#emptyNoVer").hidden = rows.length !== 0;
  rows.forEach((it) => {
    const tr = document.createElement("tr");
    tr.setAttribute("data-mk", it.matchKey);
    tr.innerHTML = `
      <td>${norm(it.fecha)}</td><td>${labelIns(it)}</td><td>${money(it.total)}</td>
      <td>${norm(it.medio)}</td><td>${norm(it.documento) || ""}</td>
      <td><code>${norm(it.matchKey)}</code></td>`;
    tbody.appendChild(tr);
  });
}

function renderIngresos() {
  const tbody = $("#tblIng tbody");
  tbody.innerHTML = "";
  const q = low($("#qIng")?.value || "");
  let rows = state.ingresos.slice();
  if (q) {
    rows = rows.filter(
      (r) => low(r.matchKey).includes(q) || low(r.medio).includes(q) || low(r.fecha).includes(q) || low(r.factura).includes(q)
    );
  }
  $("#emptyIng").hidden = rows.length !== 0;
  rows.forEach((it) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td>${norm(it.fecha)}</td><td>${money(it.total)}</td><td>${norm(it.medio)}</td><td>${norm(it.factura)}</td><td><code>${norm(it.matchKey)}</code></td>`;
    tbody.appendChild(tr);
  });
}

function renderSearch(results) {
  const tbody = $("#tblSearch tbody");
  tbody.innerHTML = "";
  $("#emptySearch").hidden = !!(results && results.length);
  (results || []).forEach((it) => {
    const tr = document.createElement("tr");
    tr.setAttribute("data-mk", it.matchKey);
    tr.innerHTML = `
      <td>${norm(it.fecha)}</td><td>${labelIns(it)}</td><td>${money(it.total)}</td>
      <td>${norm(it.medio)}</td><td>${norm(it.documento) || ""}</td>
      <td><code>${norm(it.matchKey)}</code></td><td>${norm(it.fevm)}</td>`;
    tbody.appendChild(tr);
  });
}

function bindRowDetailClicks(tbodySel) {
  const tbody = $(tbodySel);
  tbody.onclick = (ev) => {
    const cb = ev.target?.closest?.('input[type="checkbox"]');
    if (cb) return;
    const tr = ev.target?.closest?.("tr");
    if (!tr) return;
    const mk = tr.getAttribute("data-mk");
    const item = state.byMk.get(mk);
    if (item) openDetail(item);
  };
}

function rebuildIndex() {
  state.byMk.clear();
  [...state.pendientes, ...state.facturadas, ...state.nover].forEach((it) => {
    const mk = norm(it.matchKey);
    if (mk) state.byMk.set(mk, it);
  });
}

async function refresh() {
  const c = getCfg();
  if (!c.token) {
    $("#dlg")?.showModal?.();
    return toast("Pon token en Ajustes 🙂");
  }
  const btn = $("#btnRefresh");
  if (btn) btn.disabled = true;
  try {
    const data = await apiGet("billing_lists");
    state.pendientes = data.pendientes_facturar || [];
    state.facturadas = data.facturadas || [];
    state.nover = data.no_verificadas || [];
    state.ingresos = data.ingresos_no_identificados || [];
    state.selected.clear();
    rebuildIndex();
    fillMedios();
    renderPendientes();
    renderFacturadas();
    renderNoVer();
    renderIngresos();
    setKpis();

    const btnMatches = $("#btnMatches");
    if (btnMatches) btnMatches.style.display = state.nover.length && state.ingresos.length ? "inline-flex" : "none";

    toast("Listo ✅");
  } catch (e) {
    console.error(e);
    toast(e.message || String(e));
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function markInvoice() {
  const fevm = norm($("#inFEVM")?.value);
  if (!fevm) return toast("Escribe FEVM primero.");
  const keys = Array.from(state.selected);
  if (!keys.length) return toast("Selecciona al menos una fila.");
  const btn = $("#btnMark");
  if (btn) btn.disabled = true;
  try {
    await apiPost("set_invoice", { matchKeys: keys, facturaNo: fevm });
    $("#inFEVM").value = "";
    await refresh();
    toast("Facturado ✅");
  } catch (e) {
    console.error(e);
    toast(e.message || String(e));
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function runSearch() {
  const q = norm($("#qSearch")?.value);
  if (!q) return renderSearch([]);
  const type = norm($("#searchType")?.value) || "text";
  const btn = $("#btnSearch");
  if (btn) btn.disabled = true;
  try {
    const data = await apiGet("invoice_search", { q, type });
    renderSearch(data.results || []);
  } catch (e) {
    console.error(e);
    toast(e.message || String(e));
  } finally {
    if (btn) btn.disabled = false;
  }
}

function setTab(name) {
  $$(".tab").forEach((b) => b.classList.toggle("is-active", b.dataset.tab === name));
  $("#tab-pendientes").hidden = name !== "pendientes";
  $("#tab-facturadas").hidden = name !== "facturadas";
  $("#tab-nover").hidden = name !== "nover";
  $("#tab-ingresos").hidden = name !== "ingresos";
  $("#tab-buscar").hidden = name !== "buscar";
}

function debounce(fn, ms = 200) {
  let t = 0;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}

function boot() {
  $$(".tab").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));

  $("#btnSettings").addEventListener("click", () => {
    const c = getCfg();
    $("#cfgUrl").value = c.url || DEFAULT_URL;
    $("#cfgToken").value = c.token || "";
    $("#dlg").showModal();
  });

  $("#btnSaveCfg").addEventListener("click", () => {
    setCfg({ url: norm($("#cfgUrl").value) || DEFAULT_URL, token: norm($("#cfgToken").value) });
    toast("Guardado ✅");
    setTimeout(refresh, 50);
  });

  $("#btnRefresh").addEventListener("click", refresh);
  $("#btnMark").addEventListener("click", markInvoice);

  $("#btnSelectAll").addEventListener("click", () => {
    state.pendientes.forEach((it) => it.matchKey && state.selected.add(it.matchKey));
    renderPendientes();
    setKpis();
  });
  $("#btnClearSel").addEventListener("click", () => {
    state.selected.clear();
    renderPendientes();
    setKpis();
  });

  $("#btnSearch").addEventListener("click", runSearch);
  $("#qSearch").addEventListener("keydown", (e) => e.key === "Enter" && runSearch());

  $("#qPend").addEventListener("input", debounce(renderPendientes, 140));
  $("#fMedio").addEventListener("change", renderPendientes);
  $("#qFact").addEventListener("input", debounce(renderFacturadas, 140));
  $("#qNoVer").addEventListener("input", debounce(renderNoVer, 140));
  $("#qIng").addEventListener("input", debounce(renderIngresos, 140));

  bindRowDetailClicks("#tblPend tbody");
  bindRowDetailClicks("#tblFact tbody");
  bindRowDetailClicks("#tblNoVer tbody");
  bindRowDetailClicks("#tblSearch tbody");

  // clientes
  $("#btnClient").addEventListener("click", () => openClientDialog(""));
  $("#btnFindClient").addEventListener("click", runClientSearch_);
  $("#cDocInput").addEventListener("keydown", (e) => e.key === "Enter" && runClientSearch_());
  $("#btnCopyClient").addEventListener("click", copyClient_);

  // matches dialog is included in HTML; button only opens it (logic can be added later)
  $("#btnMatches").addEventListener("click", () => $("#dlgMatches")?.showModal?.());

  refresh();
}

document.addEventListener("DOMContentLoaded", boot);
