// Prueba de robot.js con un SAP simulado. Uso: node robot.test.js
const assert = require("assert");
const { runCompany, hasOffer } = require("./robot");

function fakeSap({ invoices, groups }) {
  const updates = [];
  return {
    updates,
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
        // Simula paginación: primera página con nextLink, segunda sin él.
        if (url.includes("$skip=1")) return { data: { value: invoices.slice(1) } };
        return { data: { value: invoices.slice(0, 1), "odata.nextLink": "Invoices?$skip=1" } };
      }
      const cardCode = url.match(/CardCode eq '(.+)'/)[1];
      return { data: { value: cardCode in groups ? [{ CardCode: cardCode, GroupCode: groups[cardCode] }] : [] } };
    },
  };
}

(async () => {
  assert.strictEqual(hasOffer({ DocumentLines: [{ U_GSP_OFFCODE: "214" }] }), true);
  assert.strictEqual(hasOffer({ DocumentLines: [{ U_GSP_OFFCODE: 214 }] }), true);
  assert.strictEqual(hasOffer({ DocumentLines: [{ U_GSP_OFFCODE: "2140" }, {}] }), false);
  assert.strictEqual(hasOffer({}), false);

  // Primera ejecución: guarda el último DocEntry y no promueve a nadie.
  const first = fakeSap({ invoices: [], groups: {} });
  assert.strictEqual(await runCompany("AMPHORA", undefined, first), 50);
  assert.deepStrictEqual(first.updates, []);

  const sap = fakeSap({
    invoices: [
      { DocEntry: 51, CardCode: "C1-9", DocumentLines: [{ U_GSP_OFFCODE: "214" }] }, // 185 → 100
      { DocEntry: 52, CardCode: "C2-7", DocumentLines: [{ U_GSP_OFFCODE: "214" }] }, // ya en 100
      { DocEntry: 53, CardCode: "C3-5", DocumentLines: [{ U_GSP_OFFCODE: "999" }] }, // otra oferta
      { DocEntry: 54, CardCode: "C4-K", DocumentLines: [{ U_GSP_OFFCODE: "214" }] }, // otro grupo
    ],
    groups: { "C1-9": 185, "C2-7": 100, "C3-5": 185, "C4-K": 120 },
  });
  assert.strictEqual(await runCompany("AMPHORA", 50, sap), 54);
  assert.deepStrictEqual(sap.updates, [["C1-9", 100]]);

  // Sin ventas nuevas el estado no cambia.
  assert.strictEqual(await runCompany("AMPHORA", 54, fakeSap({ invoices: [], groups: {} })), 54);

  console.log("robot.test.js OK");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
