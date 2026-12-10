// Robot de fidelización: cada N minutos busca facturas/boletas nuevas (OINV) con
// alguna línea U_GSP_OFFCODE = '214' y pasa al socio de Fidelización (185) a
// Clientes Nacionales (100). Uso: node robot.js [--once]
const fs = require("fs");
const path = require("path");
const sap = require("./server");

const OFFER_CODE = "214";
const BRANDS = ["AMPHORA", "RENATTA", "SCALPERS"];
const INTERVAL_MS = Number(process.env.ROBOT_INTERVAL_MIN || 10) * 60 * 1000;
const STATE_FILE = path.join(__dirname, "robot-state.json");

function log(message) {
  console.log(`${new Date().toISOString()} [robot] ${message}`);
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

function writeState(state) {
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function hasOffer(invoice) {
  return (invoice.DocumentLines || []).some((line) => String(line.U_GSP_OFFCODE ?? "").trim() === OFFER_CODE);
}

async function getAll(endpoint, cookies, deps) {
  const rows = [];
  let next = endpoint;
  while (next) {
    const { data } = await deps.requestSap("GET", next, undefined, cookies);
    rows.push(...(data.value || []));
    next = data["odata.nextLink"] || data["@odata.nextLink"] || null;
  }
  return rows;
}

async function promoteIfFidelizacion(cardCode, cookies, deps) {
  const filter = encodeURIComponent(`CardCode eq '${deps.escapeOData(cardCode)}'`);
  const { data } = await deps.requestSap(
    "GET",
    `BusinessPartners?$select=CardCode,GroupCode&$top=1&$filter=${filter}`,
    undefined,
    cookies
  );
  const partner = data.value?.[0];
  if (!partner || partner.GroupCode !== deps.GROUP_FIDELIZACION) return false;

  await deps.updateBusinessPartner(cardCode, { GroupCode: deps.GROUP_NACIONALES }, cookies, () => {});
  return true;
}

// Procesa una empresa y devuelve el nuevo último DocEntry revisado.
async function runCompany(brand, lastDocEntry, deps) {
  const companyDb = deps.resolveCompanyDbFromBrand(brand);
  const { cookies } = await deps.loginSapForCompany(companyDb, () => {});

  if (lastDocEntry === undefined) {
    // Primera ejecución: solo cuentan las ventas posteriores a la activación.
    const [latest] = (await deps.requestSap("GET", "Invoices?$select=DocEntry&$orderby=DocEntry desc&$top=1", undefined, cookies)).data.value || [];
    const start = latest?.DocEntry || 0;
    log(`${brand}: inicio de seguimiento desde DocEntry ${start}.`);
    return start;
  }

  const filter = encodeURIComponent(`DocEntry gt ${lastDocEntry} and Cancelled eq 'tNO'`);
  const invoices = await getAll(
    `Invoices?$select=DocEntry,CardCode,DocumentLines&$orderby=DocEntry&$filter=${filter}`,
    cookies,
    deps
  );

  let last = lastDocEntry;
  for (const invoice of invoices) {
    if (hasOffer(invoice) && (await promoteIfFidelizacion(invoice.CardCode, cookies, deps))) {
      log(`${brand}: ${invoice.CardCode} ${deps.GROUP_FIDELIZACION}→${deps.GROUP_NACIONALES} (DocEntry ${invoice.DocEntry}).`);
    }
    last = Math.max(last, invoice.DocEntry);
  }
  return last;
}

async function runCycle(deps = sap) {
  const state = readState();
  for (const brand of BRANDS) {
    try {
      const companyDb = deps.resolveCompanyDbFromBrand(brand);
      state[companyDb] = await runCompany(brand, state[companyDb], deps);
      writeState(state);
    } catch (error) {
      // Un error no avanza el estado: la factura se reintenta en el próximo ciclo.
      log(`${brand}: ERROR ${error.message}`);
    }
  }
}

function loop() {
  runCycle()
    .catch((error) => log(`ERROR en el ciclo: ${error.message}`))
    .finally(() => setTimeout(loop, INTERVAL_MS));
}

if (require.main === module) {
  sap.assertRequiredSapConfig();
  if (process.argv.includes("--once")) {
    runCycle().then(() => log("Ciclo terminado."));
  } else {
    log(`Iniciado. Revisa cada ${INTERVAL_MS / 60000} minutos.`);
    loop();
  }
}

module.exports = { runCompany, hasOffer };
