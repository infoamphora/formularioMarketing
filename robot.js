// Robot de fidelización: cada N minutos busca facturas/boletas nuevas (OINV) con
// la oferta 214 (en la línea, o en @GSP_TPVDISCOUNTS si la línea trae "*") y pasa
// al socio de Fidelización (185) a Clientes Nacionales (100).
// Uso: node robot.js [--once | --check "VTI - 89A - CAJA 01 - 109788" [MARCA]]
const fs = require("fs");
const path = require("path");
const sap = require("./server");

const OFFER_CODE = "214";
const BRANDS = ["AMPHORA", "RENATTA", "SCALPERS"];
const BATCH_SIZE = 20; // tamaño de página por defecto de Service Layer
const INTERVAL_MS =Number(process.env.ROBOT_INTERVAL_MIN || 10) * 60 * 1000;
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

// "VTI - 89A - CAJA 01 - 109788" → venta del TPV (tipo, tienda, caja, número).
function parseTpvRef(ref) {
  const parts = String(ref || "").split(" - ").map((part) => part.trim());
  if (parts.length !== 4 || !/^\d+$/.test(parts[3])) return null;
  const [docType, whsCode, cashBox, docNum] = parts;
  return { docType, whsCode, cashBox, docNum: Number(docNum) };
}

// Con varias ofertas en una línea el TPV guarda "*" en U_GSP_OFFCODE; el detalle
// de cada oferta aplicada queda en la tabla @GSP_TPVDISCOUNTS de la venta TPV.
async function tpvSaleHasOffer(tpv, cookies, deps) {
  const q = deps.escapeOData;
  const filter = encodeURIComponent(
    `U_GSP_WHSCODE eq '${q(tpv.whsCode)}' and U_GSP_CASHBOX eq '${q(tpv.cashBox)}' and ` +
      `U_GSP_DOCTYPE eq '${q(tpv.docType)}' and U_GSP_DOCNUM eq ${tpv.docNum} and U_GSP_OFFCODE eq '${OFFER_CODE}'`
  );
  const { data } = await deps.requestSap("GET", `U_GSP_TPVDISCOUNTS?$select=Code&$top=1&$filter=${filter}`, undefined, cookies);
  return (data.value || []).length > 0;
}

async function hasOffer(invoice, cookies, deps) {
  const codes = (invoice.DocumentLines || []).map((line) => String(line.U_GSP_OFFCODE ?? "").trim());
  if (codes.includes(OFFER_CODE)) return true;
  if (!codes.includes("*")) return false;

  const tpv = parseTpvRef(invoice.U_GSP_TPVREF);
  if (!tpv) {
    log(`AVISO: DocEntry ${invoice.DocEntry} tiene ofertas combinadas (*) sin referencia TPV válida: "${invoice.U_GSP_TPVREF || ""}".`);
    return false;
  }
  return tpvSaleHasOffer(tpv, cookies, deps);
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

// Procesa una empresa por lotes y devuelve el último DocEntry revisado. Avanza por
// DocEntry (no con $skip, que se vuelve lento) y avisa el avance de cada lote con
// onProgress, para que un timeout no obligue a repetir lo ya revisado.
async function runCompany(brand, lastDocEntry, deps, onProgress = () => {}) {
  const companyDb = deps.resolveCompanyDbFromBrand(brand);
  const { cookies } = await deps.loginSapForCompany(companyDb, () => {});

  if (lastDocEntry === undefined) {
    // Primera ejecución: solo cuentan las ventas posteriores a la activación.
    const [latest] = (await deps.requestSap("GET", "Invoices?$select=DocEntry&$orderby=DocEntry desc&$top=1", undefined, cookies)).data.value || [];
    const start = latest?.DocEntry || 0;
    log(`${brand}: inicio de seguimiento desde DocEntry ${start}.`);
    return start;
  }

  let last = lastDocEntry;
  let reviewed = 0;
  for (;;) {
    const filter = encodeURIComponent(`DocEntry gt ${last} and Cancelled eq 'tNO'`);
    const { data } = await deps.requestSap(
      "GET",
      `Invoices?$select=DocEntry,CardCode,U_GSP_TPVREF,DocumentLines&$orderby=DocEntry&$top=${BATCH_SIZE}&$filter=${filter}`,
      undefined,
      cookies
    );
    const invoices = data.value || [];

    for (const invoice of invoices) {
      if ((await hasOffer(invoice, cookies, deps)) && (await promoteIfFidelizacion(invoice.CardCode, cookies, deps))) {
        log(`${brand}: ${invoice.CardCode} ${deps.GROUP_FIDELIZACION}→${deps.GROUP_NACIONALES} (DocEntry ${invoice.DocEntry}).`);
      }
    }
    if (!invoices.length) break;

    last = Math.max(last, ...invoices.map((invoice) => invoice.DocEntry));
    reviewed += invoices.length;
    onProgress(last);
    if (invoices.length < BATCH_SIZE) break;
  }

  if (reviewed) log(`${brand}: ${reviewed} facturas revisadas, hasta DocEntry ${last}.`);
  return last;
}

async function runCycle(deps = sap) {
  const state = readState();
  const done = new Set();
  for (const brand of BRANDS) {
    try {
      const companyDb = deps.resolveCompanyDbFromBrand(brand);
      // Varias marcas pueden compartir la misma CompanyDB: se revisa una sola vez.
      if (done.has(companyDb)) continue;
      done.add(companyDb);

      const save = (last) => {
        state[companyDb] = last;
        writeState(state);
      };
      save(await runCompany(brand, state[companyDb], deps, save));
    } catch (error) {
      // Lo guardado por lotes se conserva; el lote que falló se reintenta en el próximo ciclo.
      log(`${brand}: ERROR ${error.message}`);
    }
  }
}

function loop() {
  runCycle()
    .catch((error) => log(`ERROR en el ciclo: ${error.message}`))
    .finally(() => setTimeout(loop, INTERVAL_MS));
}

// node robot.js --check "VTI - 89A - CAJA 01 - 109788" [MARCA]: revisa una venta sin modificar nada.
async function checkSale(ref, brand = "AMPHORA") {
  const tpv = parseTpvRef(ref);
  if (!tpv) throw new Error(`Referencia TPV inválida: "${ref}". Formato: "VTI - 89A - CAJA 01 - 109788".`);
  const { cookies } = await sap.loginSapForCompany(sap.resolveCompanyDbFromBrand(brand), () => {});
  const found = await tpvSaleHasOffer(tpv, cookies, sap);
  log(`${brand}: venta "${ref}" ${found ? "SÍ" : "NO"} tiene la oferta ${OFFER_CODE}.`);
}

if (require.main === module) {
  sap.assertRequiredSapConfig();
  const checkIndex = process.argv.indexOf("--check");
  if (checkIndex !== -1) {
    checkSale(process.argv[checkIndex + 1], process.argv[checkIndex + 2]).catch((error) => {
      log(`ERROR ${error.message}`);
      process.exitCode = 1;
    });
  } else if (process.argv.includes("--once")) {
    runCycle().then(() => log("Ciclo terminado."));
  } else {
    log(`Iniciado. Revisa cada ${INTERVAL_MS / 60000} minutos.`);
    loop();
  }
}

module.exports = { runCompany, hasOffer, parseTpvRef };
