import assert from "node:assert/strict";
import fs from "node:fs";
import { classifyUltraFv3OrderLookup, extractMatchedOperationalStatus, extractOperationalStatus, normalizeOperationalOrderStatus, sanitizeErpOrderErrorMessage } from "./erpOrderService.js";

const expected = { pedidoIdImportacao: "import-123", numPedido: "42" };
for (const [raw, mapped] of [["DIGITADO", "pendente"], ["ACEITO", "pendente"], ["PARCIAL", "parcial"], ["FINALIZADO", "entregue"], ["CANCELADO", "cancelado"]] as const) {
  const result = classifyUltraFv3OrderLookup({ PEDIDO_ID_IMPORTACAO: expected.pedidoIdImportacao, NUM_PEDIDO: "42", SITUACAO_PEDIDO: raw }, expected);
  assert.equal(result.matched, true); assert.equal(result.orderStatus, mapped); assert.equal(extractOperationalStatus({ SITUACAO_PEDIDO: raw }), raw);
  assert.equal(normalizeOperationalOrderStatus(raw), raw);
}

const representative = { status: "FINALIZADO", data: [{ PEDIDO_ID_IMPORTACAO: expected.pedidoIdImportacao, NUM_PEDIDO: "42", SITUACAO_PEDIDO: "CANCELADO" }] };
assert.equal(classifyUltraFv3OrderLookup(representative, expected).orderStatus, "cancelado");
assert.equal(extractMatchedOperationalStatus(representative, expected), "CANCELADO", "situação do registro identificado prevalece sobre envelope genérico");
assert.equal(extractMatchedOperationalStatus({ data: [{ PEDIDO_ID_IMPORTACAO: "other", SITUACAO_PEDIDO: "CANCELADO" }] }, expected), null);
assert.equal(classifyUltraFv3OrderLookup({ PEDIDO_ID_IMPORTACAO: "other", SITUACAO_PEDIDO: "FINALIZADO" }, expected).matched, false);
assert.equal(classifyUltraFv3OrderLookup({ PEDIDO_ID_IMPORTACAO: expected.pedidoIdImportacao, SITUACAO_PEDIDO: "ESTADO_NOVO" }, expected).orderStatus, "pendente");
assert.equal(normalizeOperationalOrderStatus("ESTADO_NOVO"), "UNKNOWN");
assert.equal(classifyUltraFv3OrderLookup({ PEDIDO_ID: "erp-7", SITUACAO_PEDIDO: "FINALIZADO" }, { ...expected, erpOrderId: "erp-7" }).matched, true);
assert.equal(classifyUltraFv3OrderLookup({ NUM_PEDIDO: "900118", SITUACAO_PEDIDO: "FINALIZADO" }, { ...expected, erpOrderNumber: "900118" }).matched, true);
// /orderStatus real (dados fictícios): filtro ignorado, todos os pedidos, situação com espaços no final.
const allOrders = { message: "OK", data: [
  { PEDIDO_ID_IMPORTACAO: "other-1", SITUACAO_PEDIDO: "CANCELADO" },
  { PEDIDO_ID_IMPORTACAO: expected.pedidoIdImportacao, SITUACAO_PEDIDO: "ACEITO    " },
  { PEDIDO_ID_IMPORTACAO: "other-2", SITUACAO_PEDIDO: "FINALIZADO" },
] };
assert.equal(extractMatchedOperationalStatus(allOrders, expected), "ACEITO", "registro do pedido, sem espaços, mesmo fora da primeira posição");
assert.equal(classifyUltraFv3OrderLookup(allOrders, expected).orderStatus, "pendente");
assert.equal(normalizeOperationalOrderStatus("ACEITO    "), "ACEITO");
// Resposta do POST /orders: com identificador, só o registro do pedido enviado; sem nenhum, leitura antiga.
assert.equal(extractOperationalStatus(allOrders, expected), "ACEITO");
assert.equal(extractOperationalStatus({ data: [{ PEDIDO_ID_IMPORTACAO: "other-1", SITUACAO_PEDIDO: "CANCELADO" }] }, expected), null);
assert.equal(extractOperationalStatus({ SITUACAO_PEDIDO: "DIGITADO" }, expected), "DIGITADO");
assert.equal(extractOperationalStatus({ PEDIDO_ID: "erp-9", NUM_PEDIDO: "42", SITUACAO_PEDIDO: "DIGITADO" }, { ...expected, erpOrderId: "erp-9" }), "DIGITADO");
assert.doesNotMatch(sanitizeErpOrderErrorMessage("token=secret password=hunter2 CPF 123.456.789-00"), /secret|hunter2|456[.]789/);

// A projeção por pedido saiu da rota para orderStatusProjection.ts; as asserções leem os dois.
const routes = fs.readFileSync(new URL("../routes/orderRoutes.ts", import.meta.url), "utf8") + fs.readFileSync(new URL("./orderStatusProjection.ts", import.meta.url), "utf8");
assert.match(routes, /client:\s*\{ tenantId \}/, "listagem deve restringir pelo tenant do cliente");
assert.match(routes, /role === "vendedor"[\s\S]*ownerSellerId: req\.user!\.id/, "vendedor deve ser restrito ao próprio escopo");
assert.doesNotMatch(routes, /req\.(body|query)\.tenantId/, "tenant nunca pode vir do navegador");
assert.match(routes, /requestAuthorizationStatus/, "autorização de solicitações deve permanecer separada do status operacional");
assert.match(routes, /summarizeOrders\(items\)/, "agregação deve operar uma vez por pedido projetado");
assert.match(routes, /status-consultation/, "consulta explícita de status deve existir");
assert.match(routes, /nullableNumber/, "quantidade ausente não pode virar zero");
const service = fs.readFileSync(new URL("./erpOrderService.ts", import.meta.url), "utf8");
assert.match(service, /order\.pedidoIdImportacao, order\.erpOrderId, order\.erpOrderNumber, order\.numPedido/);
assert.doesNotMatch(service.slice(service.indexOf("export async function syncErpOrderStatuses")), /method:\s*["']POST["']/);

console.log("Orders module regression tests passed");

assert.match(service, /statusSyncedAt: \{ lte: syncStartedAt \}/, "sincronização antiga não pode sobrescrever execução iniciada depois");
