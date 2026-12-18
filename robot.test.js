// Prueba de robot.js con un SAP simulado. Uso: node robot.test.js
const assert = require("assert");
const { runCompany, hasOffer, parseTpvRef } = require("./robot");

// tpvOffers: { "<número venta TPV>": ["213", "214"] } simula @GSP_TPVDISCOUNTS.
function fakeSap({ invoices = [], groups = {}, tpvOffers = {} }) {
  const updates = [];
  const tpvQueries = [];
  return {
    updates,
    tpvQueries,
    GROUP_FIDELIZACION: 185,
    GROUP_NACIONALES: 100,
    escapeOData: (v) => String(v).replace(/'/g, "''"),
    resolveCompanyDbFromBrand: () => "TESTDB",
    loginSapForCompany: async () => ({ cookies: [] }),
    updateBusinessPartner: async (cardCode, payload) => updates.push([cardCode, payload.GroupCode]),
    requestSap: async (_method, endpoint) => {
      const url = decodeURIComponent(endpoint);
      if (url.startsWith("Invoices?$select=DocEntry&")) return { data: { value: [{ DocEntry: 50 }] } };
      if (url.startsWith("Invoices?")) {
        // Lotes por DocEntry: devuelve las siguientes $top facturas con DocEntry mayor al pedido.
        const after = Number(url.match(/DocEntry gt (\d+)/)[1]);
        const top = Number(url.match(/\$top=(\d+)/)[1]);
        return { data: { value: invoices.filter((inv) => inv.DocEntry > after).slice(0, top) } };
      }
      if (url.startsWith("U_GSP_TPVDISCOUNTS?")) {
        tpvQueries.push(url);
        const docNum = url.match(/U_GSP_DOCNUM eq (\d+)/)[1];
        const offer = url.match(/U_GSP_OFFCODE eq '(\w+)'/)[1];
        return { data: { value: (tpvOffers[docNum] || []).includes(offer) ? [{ Code: "x" }] : [] } };
      }
      const cardCode = url.match(/CardCode eq '(.+)'/)[1];
      return { data: { value: cardCode in groups ? [{ CardCode: cardCode, GroupCode: groups[cardCode] }] : [] } };
    },
  };
}

const line = (code) => ({ DocumentLines: [{ U_GSP_OFFCODE: code }] });

(async () => {
  assert.deepStrictEqual(parseTpvRef("VTI - 89A - CAJA 01 - 109788"), {
    docType: "VTI",
    whsCode: "89A",
    cashBox: "CAJA 01",
    docNum: 109788,
  });
  assert.strictEqual(parseTpvRef(""), null);
  assert.strictEqual(parseTpvRef("VTI - 89A - CAJA 01"), null);
  assert.strictEqual(parseTpvRef("VTI - 89A - CAJA 01 - X1"), null);

  const none = fakeSap({});
  assert.strictEqual(await hasOffer(line("214"), [], none), true);
  assert.strictEqual(await hasOffer(line(214), [], none), true);
  assert.strictEqual(await hasOffer({ DocumentLines: [{ U_GSP_OFFCODE: "2140" }, {}] }, [], none), false);
  assert.strictEqual(await hasOffer({}, [], none), false);
  assert.deepStrictEqual(none.tpvQueries, [], "sin '*' no se consulta la tabla del TPV");

  // "*" sin referencia TPV válida: no se puede verificar, no cuenta.
  assert.strictEqual(await hasOffer({ DocEntry: 1, ...line("*") }, [], none), false);

  // "*" con referencia: se consulta @GSP_TPVDISCOUNTS de esa venta.
  const tpv = fakeSap({ tpvOffers: { 109788: ["213", "214"], 200: ["213"] } });
  assert.strictEqual(await hasOffer({ U_GSP_TPVREF: "VTI - 89A - CAJA 01 - 109788", ...line("*") }, [], tpv), true);
  assert.strictEqual(await hasOffer({ U_GSP_TPVREF: "VTI - 89A - CAJA 01 - 200", ...line("*") }, [], tpv), false);
  assert.match(tpv.tpvQueries[0], /U_GSP_WHSCODE eq '89A' and U_GSP_CASHBOX eq 'CAJA 01' and U_GSP_DOCTYPE eq 'VTI' and U_GSP_DOCNUM eq 109788 and U_GSP_OFFCODE eq '214'/);

  // Primera ejecución: guarda el último DocEntry y no promueve a nadie.
  const first = fakeSap({});
  assert.strictEqual(await runCompany("AMPHORA", undefined, first), 50);
  assert.deepStrictEqual(first.updates, []);

  const sap = fakeSap({
    invoices: [
      { DocEntry: 51, CardCode: "C1-9", ...line("214") }, // 185 → 100
      { DocEntry: 52, CardCode: "C2-7", ...line("214") }, // ya en 100
      { DocEntry: 53, CardCode: "C3-5", ...line("999") }, // otra oferta
      { DocEntry: 54, CardCode: "C4-K", ...line("214") }, // otro grupo
      { DocEntry: 55, CardCode: "C5-3", U_GSP_TPVREF: "VTI - 89A - CAJA 01 - 300", ...line("*") }, // 213+214 → 100
      { DocEntry: 56, CardCode: "C6-1", U_GSP_TPVREF: "VTI - 89A - CAJA 01 - 301", ...line("*") }, // * sin 214
    ],
    groups: { "C1-9": 185, "C2-7": 100, "C3-5": 185, "C4-K": 120, "C5-3": 185, "C6-1": 185 },
    tpvOffers: { 300: ["213", "214"], 301: ["213", "97"] },
  });
  assert.strictEqual(await runCompany("AMPHORA", 50, sap), 56);
  assert.deepStrictEqual(sap.updates, [["C1-9", 100], ["C5-3", 100]]);

  // Sin ventas nuevas el estado no cambia.
  assert.strictEqual(await runCompany("AMPHORA", 56, fakeSap({})), 56);

  // Muchas facturas: se procesan en lotes de 20 y se guarda el avance de cada lote.
  const many = Array.from({ length: 45 }, (_, i) => ({ DocEntry: 101 + i, CardCode: `C${101 + i}`, ...line("999") }));
  many[44] = { DocEntry: 145, CardCode: "C145", ...line("214") };
  const batches = fakeSap({ invoices: many, groups: { C145: 185 } });
  const progress = [];
  assert.strictEqual(await runCompany("AMPHORA", 100, batches, (last) => progress.push(last)), 145);
  assert.deepStrictEqual(progress, [120, 140, 145]);
  assert.deepStrictEqual(batches.updates, [["C145", 100]]);

  // Si un lote falla, el avance de los lotes anteriores ya quedó guardado.
  const failing = fakeSap({ invoices: many, groups: {} });
  const realRequest = failing.requestSap;
  failing.requestSap = async (method, endpoint, ...rest) => {
    if (decodeURIComponent(endpoint).includes("DocEntry gt 120")) throw new Error("Timeout conectando a SAP");
    return realRequest(method, endpoint, ...rest);
  };
  const saved = [];
  await assert.rejects(runCompany("AMPHORA", 100, failing, (last) => saved.push(last)), /Timeout/);
  assert.deepStrictEqual(saved, [120]);

  console.log("robot.test.js OK");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
