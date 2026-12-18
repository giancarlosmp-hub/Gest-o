import {
  ErpOrderFulfillmentStatus,
  ErpOperationalOrderStatus,
  ErpOrderSyncStatus,
  Prisma,
  type OpportunityItem,
  type Product,
  type User,
} from "@prisma/client";
import { randomUUID } from "node:crypto";
import { normalizeErpParameterCode, type ErpOrderGenerationInput, type ErpOrderParameterValue } from "@salesforce-pro/shared";
import { prisma } from "../config/prisma.js";
import { env } from "../config/env.js";
import { assertErpRuntimeConfigForOrderSubmission } from "./erpRuntimeConfig.js";
import { logApiEvent } from "../utils/logger.js";
import { isUltraFv3TimeoutError, ULTRAFV3_ORDER_REQUEST_TIMEOUT_MS, ULTRAFV3_REQUEST_TIMEOUT_MS, UltraFv3IntegrationError, ultraFv3Client, type UltraFv3Credentials } from "./ultraFv3Client.js";
import { decryptErpCredential } from "./erpCredentialCrypto.js";
import { requestUltraFv3ReadOnlyWithCredentialsRetry, requestUltraFv3ReadOnlyWithRetry } from "./ultraFv3SyncService.js";
import { reserveNextErpOrderNumber } from "./erpOrderNumberSequenceService.js";
import { isErpReferenceEligible } from "../utils/erpReferenceValidation.js";
import { assertOpportunityItemsMatchErp } from "./opportunityItemErpPrice.js";

const SALESMEN_CONFIG_KEY = "erp.ultrafv3.salesmen";
const SALESMEN_ORDER_SEQUENCE_ENDPOINT = "/salesmen";
const SALESMEN_ORDER_SEQUENCE_TIMEOUT_MS = 10_000;
const logErpOrderRouteStage = (
  message: "[ERP ORDER BEFORE SALESMEN]" | "[ERP ORDER AFTER SALESMEN]" | "[ERP ORDER BEFORE ULTRAFV3 ORDERS]" | "[ERP ORDER AFTER ULTRAFV3 ORDERS]",
  context: {
    correlationId: string;
    opportunityId: string;
    userId: string | null;
    routeStage: string;
    startedAt: number;
    pedidoIdImportacao?: string;
    erpOrderSyncId?: string;
    endpoint?: string;
  },
  extra: Record<string, unknown> = {},
) => {
  logApiEvent("INFO", message, {
    correlationId: context.correlationId,
    opportunityId: context.opportunityId,
    userId: context.userId,
    durationMs: Date.now() - context.startedAt,
    routeStage: context.routeStage,
    ...(context.pedidoIdImportacao ? { pedidoIdImportacao: context.pedidoIdImportacao } : {}),
    ...(context.erpOrderSyncId ? { erpOrderSyncId: context.erpOrderSyncId } : {}),
    ...(context.endpoint ? { endpoint: context.endpoint } : {}),
    ...extra,
  });
};

const ERP_ORDER_ADVISORY_LOCK_NAMESPACE = 73_001;
const NUM_PEDIDO_MAX_LENGTH = 15;
export const NUM_PEDIDO_PATTERN = /^\d{1,15}$/;
const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const previous = this.tail;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}

const erpOrderNumPedidoMutex = new AsyncMutex();

const resolveOrderItemProductClassCode = (item: Pick<OpportunityItem, "erpProductClassCode">) => item.erpProductClassCode?.trim() || "";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const SENSITIVE_KEY_PATTERN = /authorization|token|password|senha|secret|credential|cookie/i;
const DOCUMENT_KEY_PATTERN = /document|documento|cpf|cnpj|email|telefone|phone|celular|endereco|address|cliente|razao|fantasia/i;
const PERSON_NAME_KEY_PATTERN = /(^|_)(nome|name|vendedor|salesman|seller)(_|$)/i;

const redactSensitiveText = (value: string) => value
  .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+/gi, "Bearer ***")
  .replace(/(authorization|token|password|senha)\s*[:=]\s*[^,;\s]+/gi, "$1=***")
  .replace(/\b(\d{3})\d{6}(\d{2})\b/g, "$1***$2")
  .replace(/\b(\d{3})\d{9}(\d{2})\b/g, "$1***$2")
  .replace(/\b(\d{3})[.]\d{3}[.]\d{3}-?(\d{2})\b/g, "$1.***-$2")
  .replace(/\b(\d{2})[.]\d{3}[.]\d{3}[/]\d{4}-?(\d{2})\b/g, "$1.***-$2");

const maskDocument = (value: unknown) => {
  const text = String(value ?? "").trim();
  const digits = text.replace(/\D/g, "");
  if (!digits) return text ? "***" : "";
  if (digits.length <= 4) return "***";
  return `${digits.slice(0, 3)}***${digits.slice(-2)}`;
};

const maskPersonName = (value: unknown) => {
  const text = String(value ?? "").trim();
  if (!text) return "";
  const firstToken = text.split(/\s+/)[0] ?? text;
  if (firstToken.length <= 3) return `${firstToken[0] ?? "*"}***`;
  return `${firstToken.slice(0, 3).toUpperCase()}***`;
};

const sanitizeUltraValue = (value: unknown, key = ""): unknown => {
  if (SENSITIVE_KEY_PATTERN.test(key)) return "[REDACTED]";
  if (DOCUMENT_KEY_PATTERN.test(key)) return "[REDACTED]";
  if (PERSON_NAME_KEY_PATTERN.test(key) && (typeof value === "string" || typeof value === "number")) return maskPersonName(value);
  if (typeof value === "string") return redactSensitiveText(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeUltraValue(item));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([childKey, childValue]) => [childKey, sanitizeUltraValue(childValue, childKey)]));
  return value;
};

export const sanitizeErpOrderPayload = (payload: unknown) => sanitizeUltraValue(payload);
export const sanitizeErpOrderErrorMessage = (message: unknown) => redactSensitiveText(String(message || "Falha ao gerar pedido ERP."));

const buildFinalValidatedOrderPayloadLog = (payload: UltraFv3OrderPayload) => ({
  NUM_PEDIDO: payload.NUM_PEDIDO,
  PARCEIRO: maskDocument(payload.PARCEIRO),
  VENDEDOR: payload.VENDEDOR,
  OPERADOR: payload.OPERADOR,
  CODOPER: payload.CODOPER,
  CODFILIAL: payload.CODFILIAL,
  TABELA_PRECO: payload.TABELA_PRECO,
  CODCONDREC: payload.CODCONDREC,
  FORMA: payload.FORMA,
  DATA_PEDIDO: payload.DATA_PEDIDO,
  DATA_PREV_ENTREGA: payload.DATA_PREV_ENTREGA,
  ITENS: payload.ITENS.map((item) => ({
    CODPRODUTO: item["CODPRODUTO"],
    CODPRODUTO_CLAS: item["CODPRODUTO_CLAS"],
    QTD_PEDIDO: item["QTD_PEDIDO"],
    PRECO: item["PRECO"],
    UND_MEDIDA: item["UND_MEDIDA"],
  })),
});

const getResponseField = (payload: unknown, key: string) =>
  payload && typeof payload === "object" && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)[key]
    : undefined;

const toUsefulText = (value: unknown) => {
  if (typeof value === "string" && value.trim()) return redactSensitiveText(value.trim());
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value && typeof value === "object") return JSON.stringify(sanitizeUltraValue(value));
  return "";
};

type SanitizedUltraOrderFailure = {
  status: number | null;
  endpoint: "/orders";
  message: string;
  error?: unknown;
  erro?: unknown;
  Message?: unknown;
  Retorno?: unknown;
  correlationId: string;
  PEDIDO_ID_IMPORTACAO: string;
  NUM_PEDIDO: string;
  payload: unknown;
};

const sanitizeUltraOrderFailure = (
  error: unknown,
  context: { pedidoIdImportacao: string; numPedido: string; payload: unknown },
): SanitizedUltraOrderFailure => {
  const integrationError = error instanceof UltraFv3IntegrationError ? error : null;
  const diagnostics = integrationError?.diagnostics;
  const response = diagnostics?.ultraResponse;
  const fields = Object.fromEntries(
    ["error", "erro", "Message", "Retorno"]
      .map((key) => [key, getResponseField(response, key)] as const)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [key, sanitizeUltraValue(value, key)]),
  );
  const ultraMessage = toUsefulText(getResponseField(response, "message"))
    || toUsefulText(getResponseField(response, "Message"))
    || toUsefulText(getResponseField(response, "error"))
    || toUsefulText(getResponseField(response, "erro"))
    || toUsefulText(getResponseField(response, "Retorno"))
    || diagnostics?.message
    || (error instanceof Error ? error.message : String(error));
  const status = diagnostics?.status ?? integrationError?.status ?? null;
  return {
    status,
    endpoint: "/orders",
    message: `UltraFV3 rejeitou POST /orders${status ? ` (status ${status})` : ""}: ${ultraMessage}`,
    ...fields,
    correlationId: diagnostics?.correlationId || context.pedidoIdImportacao,
    PEDIDO_ID_IMPORTACAO: context.pedidoIdImportacao,
    NUM_PEDIDO: context.numPedido,
    payload: sanitizeErpOrderPayload(context.payload),
  };
};

type OrderParameterCodes = Pick<
  ErpOrderGenerationInput,
  "paymentMethodCode" | "receivingConditionCode" | "priceTableCode" | "branchCode" | "operationCode" | "expectedDeliveryDate" | "erpOrderObservation" | "simulateOnly"
>;

type NormalizedOrderParameterCodes = {
  paymentMethodCode: string;
  receivingConditionCode: string;
  priceTableCode: string;
  branchCode: string;
  operationCode: string;
  expectedDeliveryDate: string;
  erpOrderObservation: string;
  simulateOnly: boolean;
};

export type ErpOrderParameterDiagnostics = {
  paymentMethodCodeRaw: unknown;
  paymentMethodCodeNormalized: string;
  receivingConditionCodeRaw: unknown;
  receivingConditionCodeNormalized: string;
  priceTableCodeRaw: unknown;
  priceTableCodeNormalized: string;
  branchCodeRaw: unknown;
  branchCodeNormalized: string;
  operationCodeRaw: unknown;
  operationCodeNormalized: string;
  expectedDeliveryDateRaw: unknown;
  expectedDeliveryDateNormalized: string;
  erpOrderObservationRaw: unknown;
  erpOrderObservationNormalized: string;
};

const toSafeParameterRawValue = (value: ErpOrderParameterValue | undefined): unknown => {
  if (typeof value === "string" || typeof value === "number" || value == null) return value ?? null;
  if (typeof value !== "object" || Array.isArray(value)) return null;

  const safe: Record<string, unknown> = {};
  for (const key of ["code", "value", "label"] as const) {
    const candidate = value[key];
    if (typeof candidate === "string" || typeof candidate === "number") safe[key] = candidate;
  }
  return safe;
};

export const normalizeErpOrderParameterCodes = (params: Partial<OrderParameterCodes>): NormalizedOrderParameterCodes => ({
  paymentMethodCode: normalizeErpParameterCode(params.paymentMethodCode),
  receivingConditionCode: normalizeErpParameterCode(params.receivingConditionCode),
  priceTableCode: normalizeErpParameterCode(params.priceTableCode),
  branchCode: normalizeErpParameterCode(params.branchCode),
  operationCode: normalizeErpParameterCode(params.operationCode),
  expectedDeliveryDate: typeof params.expectedDeliveryDate === "string" ? params.expectedDeliveryDate.trim() : "",
  erpOrderObservation: typeof params.erpOrderObservation === "string" ? params.erpOrderObservation : "",
  simulateOnly: params.simulateOnly === true,
});

export const getErpOrderParameterDiagnostics = (params: Partial<OrderParameterCodes>): ErpOrderParameterDiagnostics => {
  const normalized = normalizeErpOrderParameterCodes(params);
  return {
    paymentMethodCodeRaw: toSafeParameterRawValue(params.paymentMethodCode),
    paymentMethodCodeNormalized: normalized.paymentMethodCode,
    receivingConditionCodeRaw: toSafeParameterRawValue(params.receivingConditionCode),
    receivingConditionCodeNormalized: normalized.receivingConditionCode,
    priceTableCodeRaw: toSafeParameterRawValue(params.priceTableCode),
    priceTableCodeNormalized: normalized.priceTableCode,
    branchCodeRaw: toSafeParameterRawValue(params.branchCode),
    branchCodeNormalized: normalized.branchCode,
    operationCodeRaw: toSafeParameterRawValue(params.operationCode),
    operationCodeNormalized: normalized.operationCode,
    expectedDeliveryDateRaw: typeof params.expectedDeliveryDate === "string" ? params.expectedDeliveryDate : null,
    expectedDeliveryDateNormalized: normalized.expectedDeliveryDate,
    erpOrderObservationRaw: typeof params.erpOrderObservation === "string" ? params.erpOrderObservation : null,
    erpOrderObservationNormalized: normalized.erpOrderObservation,
  };
};

type OpportunityForErpOrder = {
  // Tabela que precificou os itens; o pedido precisa usar a mesma (ausente = 1).
  priceTableCode?: string | null;
  id: string;
  stage: string;
  client: {
    tenantId?: string | null;
    code: string | null;
    erpCode?: string | null;
    externalCode?: string | null;
    erpClientCode?: string | null;
    rawPayload?: Prisma.JsonValue | null;
  };
  ownerSeller: Pick<User, "id" | "name" | "erpCode" | "erpOperatorCode" | "erpLoginUsername" | "erpLoginPasswordEncrypted">;
  items: Array<OpportunityItem & { product?: Pick<Product, "stockQuantity" | "unit" | "className" | "rawErpPayload"> | null }>;
};

const pickFirstValue = (payload: Record<string, unknown>, keys: string[]) => {
  for (const key of keys) {
    const value = payload[key];
    if (value !== undefined && value !== null && String(value).trim() !== "")
      return value;
  }
  return null;
};

const pickFirstString = (payload: Record<string, unknown>, keys: string[]) => {
  const value = pickFirstValue(payload, keys);
  return value === null ? "" : String(value).trim();
};

const toArray = (payload: unknown) => {
  if (Array.isArray(payload)) return payload;
  if (payload && typeof payload === "object") {
    const record = payload as Record<string, unknown>;
    for (const key of [
      "data",
      "items",
      "rows",
      "result",
      "results",
      "content",
    ]) {
      if (Array.isArray(record[key])) return record[key] as unknown[];
    }
  }
  return [];
};

const toJson = (payload: unknown): Prisma.InputJsonValue => {
  if (payload === undefined) return {} as Prisma.InputJsonValue;
  return JSON.parse(JSON.stringify(payload)) as Prisma.InputJsonValue;
};

const formatDateDot = (date: Date) => {
  const day = String(date.getUTCDate()).padStart(2, "0");
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const year = date.getUTCFullYear();
  return `${day}.${month}.${year}`;
};

const roundMoney = (value: number) => Number(value.toFixed(2));

const parseIsoDateOnlyAsUtc = (value: string) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date;
};

const toUltraNumber = (value: unknown) => {
  const numberValue = typeof value === "number" ? value : Number(String(value ?? "").trim());
  return Number.isFinite(numberValue) ? numberValue : Number.NaN;
};

const getRawProductPayload = (item: OpportunityForErpOrder["items"][number]) =>
  item.product?.rawErpPayload && typeof item.product.rawErpPayload === "object" && !Array.isArray(item.product.rawErpPayload)
    ? item.product.rawErpPayload as Record<string, unknown>
    : {};

const resolveOrderItemProductClassDescription = (item: OpportunityForErpOrder["items"][number]) => {
  const rawPayload = getRawProductPayload(item);
  return item.product?.className?.trim()
    || pickFirstString(rawPayload, ["DSCPRODUTO_CLAS", "DESCRICAO_CLASSE", "DSC_CLASSIFICACAO", "classificationName", "className", "nomeClassificacao"])
    || null;
};

const resolveOrderItemUnitFields = (item: OpportunityForErpOrder["items"][number]) => {
  const rawPayload = getRawProductPayload(item);
  const unit = (item.unit?.trim() || item.product?.unit?.trim() || pickFirstString(rawPayload, ["UND_MEDIDA", "unit", "unidade", "UNIDADE", "unitCode", "un"])).toUpperCase();
  const rawDescription = pickFirstString(rawPayload, ["DESCRICAO_UNMED", "DSCUNMED", "DESCRICAO_UNIDADE", "DSC_UNIDADE", "unitDescription", "descricaoUnidade"]);
  const descricaoUnmed = rawDescription || (unit === "SC" ? "SACO" : unit);
  return { UND_MEDIDA: unit, DESCRICAO_UNMED: descricaoUnmed.toUpperCase() };
};

const isBlankRequiredValue = (value: unknown) =>
  value === undefined || value === null || (typeof value === "string" && value.trim() === "");

const ULTRAFV3_ORDER_REQUIRED_FIELDS = [
  "PARCEIRO",
  "NUM_PEDIDO",
  "DATA_PEDIDO",
  "DATA_PREV_ENTREGA",
  "VENDEDOR",
  "OPERADOR",
  "CODOPER",
  "CODFILIAL",
  "TABELA_PRECO",
  "CODCONDREC",
  "FORMA",
  "VALOR_BRUTO",
  "VALOR_ACRESCIMO",
  "VALOR_DESCONTO",
  "VALOR_LIQUIDO",
  "QTD_PEDIDO",
  "PRIORIDADE",
  "TIPO_MOVIMENTO",
  "PEDIDO_ID_IMPORTACAO",
  "DATA_CANCELAMENTO",
  "OBS_PEDIDO",
  "OBSERVACAO_INTERNA",
  "ITENS",
] as const;

const ULTRAFV3_ORDER_FORBIDDEN_FIELDS = [
  "CODVENDEDOR",
  "FILIAL",
  "OPERACAO",
  "FORMA_PAGAMENTO",
  "CONDICAO_RECEBIMENTO",
] as const;

const ULTRAFV3_ORDER_ITEM_REQUIRED_FIELDS = [
  "PEDIDO_ID",
  "CODPRODUTO",
  "CODPRODUTO_CLAS",
  "ITEM",
  "QTD_PEDIDO",
  "PRECO",
  "PRECO_LISTA",
  "VALOR_BRUTO",
  "VALOR_ACRESCIMO",
  "VALOR_DESCONTO",
  "VALOR_LIQUIDO",
  "DESCRICAO_UNMED",
  "UND_MEDIDA",
  "QTD_UNMED",
  "PESO_EMBALAGEM",
  "PESO_PRODUTO",
  "MOTIVO_CANCELAMENTO",
  "VALOR_ICMS_DESON",
  "OBS",
  "ICMS_DESON_DESCTO_FINANCEIRO",
] as const;

export type UltraFv3OrderPayload = Record<string, unknown> & {
  PEDIDO_ID_IMPORTACAO: string;
  NUM_PEDIDO: string;
  ITENS: Array<Record<string, unknown>>;
};

export const validateUltraFv3OrderPayload = (payload: UltraFv3OrderPayload) => {
  const errors: string[] = [];
  for (const field of ULTRAFV3_ORDER_REQUIRED_FIELDS) {
    if (field === "ITENS") {
      if (!Array.isArray(payload.ITENS) || payload.ITENS.length === 0) errors.push("ITENS deve conter ao menos um item.");
      continue;
    }
    if (["PEDIDO_ID", "OBSERVACAO_INTERNA"].includes(field) ? payload[field] !== null : ["DATA_CANCELAMENTO", "OBS_PEDIDO"].includes(field) ? payload[field] === undefined || payload[field] === null : isBlankRequiredValue(payload[field])) errors.push(`Campo obrigatório ausente: ${field}.`);
  }
  for (const field of ULTRAFV3_ORDER_FORBIDDEN_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(payload, field)) errors.push(`Campo não permitido no POST /orders: ${field}.`);
  }
  const datePattern = /^\d{2}\.\d{2}\.\d{4}$/;
  for (const field of ["PARCEIRO", "VENDEDOR", "OPERADOR", "CODOPER", "CODFILIAL", "TABELA_PRECO", "CODCONDREC", "FORMA"] as const) {
    if (typeof payload[field] !== "number" || !Number.isFinite(payload[field])) errors.push(`${field} deve ser number.`);
  }
  for (const field of ["DATA_PEDIDO", "DATA_PREV_ENTREGA"] as const) {
    if (typeof payload[field] !== "string" || !datePattern.test(payload[field])) errors.push(`${field} deve estar no formato DD.MM.YYYY.`);
  }
  if (payload.PEDIDO_ID !== null) errors.push("PEDIDO_ID deve ser null.");
  if (payload.VALOR_ACRESCIMO !== 0) errors.push("VALOR_ACRESCIMO deve ser 0.");
  if (payload.DATA_CANCELAMENTO !== "") errors.push("DATA_CANCELAMENTO deve ser string vazia.");
  if (typeof payload.OBS_PEDIDO !== "string") errors.push("OBS_PEDIDO deve ser string.");
  if (payload.OBSERVACAO_INTERNA !== null) errors.push("OBSERVACAO_INTERNA deve ser null.");
  if (typeof payload.NUM_PEDIDO !== "string") errors.push("NUM_PEDIDO deve ser string.");
  else if (!normalizeUltraFv3OrderNumber(payload.NUM_PEDIDO)) errors.push(`NUM_PEDIDO deve ser string numérica maior que zero, sem zeros à esquerda e com no máximo ${NUM_PEDIDO_MAX_LENGTH} caracteres.`);
  else if (payload.NUM_PEDIDO === payload.PEDIDO_ID_IMPORTACAO) errors.push("NUM_PEDIDO não pode ser igual ao PEDIDO_ID_IMPORTACAO.");
  else if (payload.NUM_PEDIDO.includes("-") || UUID_V4_PATTERN.test(payload.NUM_PEDIDO)) errors.push("NUM_PEDIDO não pode conter UUID.");
  else if (/^PMR/i.test(payload.NUM_PEDIDO)) errors.push("NUM_PEDIDO não pode usar código interno PMR do CRM.");
  if (typeof payload.PEDIDO_ID_IMPORTACAO !== "string" || !UUID_V4_PATTERN.test(payload.PEDIDO_ID_IMPORTACAO)) {
    errors.push("PEDIDO_ID_IMPORTACAO deve ser UUID v4.");
  }
  if (payload.TIPO_MOVIMENTO !== "PEDIDO") errors.push('TIPO_MOVIMENTO deve ser "PEDIDO".');

  payload.ITENS?.forEach((item, index) => {
    const itemPath = `ITENS[${index}]`;
    for (const field of ULTRAFV3_ORDER_ITEM_REQUIRED_FIELDS) {
      if (field === "MOTIVO_CANCELAMENTO" || field === "OBS") {
        if (item[field] === undefined || item[field] === null) errors.push(`Campo obrigatório ausente: ${itemPath}.${field}.`);
        continue;
      }
      if (["PEDIDO_ID", "PESO_PRODUTO"].includes(field) ? item[field] !== null : isBlankRequiredValue(item[field])) errors.push(`Campo obrigatório ausente: ${itemPath}.${field}.`);
    }
    if (item.PEDIDO_ID !== null) errors.push(`${itemPath}.PEDIDO_ID deve ser null.`);
    if (item.ITEM !== index + 1) errors.push(`${itemPath}.ITEM deve ser sequencial iniciando em 1.`);
    if (typeof item["CODPRODUTO"] !== "number" || !Number.isFinite(item["CODPRODUTO"])) errors.push(`${itemPath}.CODPRODUTO deve ser number.`);
    if (typeof item["CODPRODUTO_CLAS"] !== "number" || !Number.isFinite(item["CODPRODUTO_CLAS"])) errors.push(`${itemPath}.CODPRODUTO_CLAS deve ser number.`);
    if (typeof item["PRECO"] !== "number" || !Number.isFinite(item["PRECO"]) || item["PRECO"] <= 0) errors.push(`${itemPath}.PRECO deve ser number maior que 0.`);
    if (item.VALOR_ACRESCIMO !== 0) errors.push(`${itemPath}.VALOR_ACRESCIMO deve ser 0.`);
    if (typeof item["UND_MEDIDA"] !== "string" || !item["UND_MEDIDA"].trim()) errors.push(`${itemPath}.UND_MEDIDA deve ser string preenchida.`);
    if (typeof item.DESCRICAO_UNMED !== "string" || !item.DESCRICAO_UNMED.trim()) errors.push(`${itemPath}.DESCRICAO_UNMED deve ser string preenchida.`);
    if (item.QTD_UNMED !== 1) errors.push(`${itemPath}.QTD_UNMED deve ser 1.`);
    if (item.PESO_EMBALAGEM !== 0) errors.push(`${itemPath}.PESO_EMBALAGEM deve ser 0.`);
    if (item.PESO_PRODUTO !== null) errors.push(`${itemPath}.PESO_PRODUTO deve ser null.`);
    if (item.MOTIVO_CANCELAMENTO !== "") errors.push(`${itemPath}.MOTIVO_CANCELAMENTO deve ser string vazia.`);
    if (item.OBS !== "") errors.push(`${itemPath}.OBS deve ser string vazia.`);
    if (item.VALOR_ICMS_DESON !== 0) errors.push(`${itemPath}.VALOR_ICMS_DESON deve ser 0.`);
    if (item.ICMS_DESON_DESCTO_FINANCEIRO !== "N") errors.push(`${itemPath}.ICMS_DESON_DESCTO_FINANCEIRO deve ser "N".`);
  });

  return errors;
};

const normalizeOrderStatus = (
  payload: Record<string, unknown>,
): ErpOrderFulfillmentStatus | null => {
  const raw = pickFirstString(payload, [
    "SITUACAO_PEDIDO",
    "situacaoPedido",
    "situacao",
    "SITUACAO",
    "orderStatus",
    "descricaoStatus",
    "status",
    "STATUS",
  ]).toLowerCase();
  if (!raw) return null;
  if (/cancel/.test(raw)) return ErpOrderFulfillmentStatus.cancelado;
  if (/entreg|finaliz/.test(raw)) return ErpOrderFulfillmentStatus.entregue;
  if (/parcial/.test(raw)) return ErpOrderFulfillmentStatus.parcial;
  if (/fatur|emitid|nota/.test(raw)) return ErpOrderFulfillmentStatus.faturado;
  if (/pend|abert|analise|análise|aguard|digitado|aceito|expedindo|suspenso/.test(raw))
    return ErpOrderFulfillmentStatus.pendente;
  return null;
};

/**
 * Situação na resposta do POST /orders. Se a resposta traz identificador de pedido, vale só o registro
 * do pedido enviado (`expected`); sem identificador nenhum, segue a leitura antiga (primeiro registro
 * com situação).
 */
export const extractOperationalStatus = (payload: unknown, expected?: ErpOrderRecordExpected): string | null => {
  if (expected) {
    const { record, identified } = findErpOrderRecord(payload, expected);
    if (identified) {
      const value = record ? pickFirstString(record, ["SITUACAO_PEDIDO", "situacaoPedido", "status", "STATUS", "situacao", "SITUACAO"]) : "";
      return value ? value.toUpperCase().slice(0, 80) : null;
    }
  }
  const records = collectReconciliationRecords(payload);
  for (const record of records) {
    const value = pickFirstString(record, ["SITUACAO_PEDIDO", "situacaoPedido", "status", "STATUS", "situacao", "SITUACAO"]);
    if (value) return value.toUpperCase().slice(0, 80);
  }
  return null;
};

export const normalizeOperationalOrderStatus = (raw: string | null): ErpOperationalOrderStatus => {
  if (!raw) return ErpOperationalOrderStatus.UNKNOWN;
  const normalized = raw.trim().toUpperCase();
  return Object.values(ErpOperationalOrderStatus).includes(normalized as ErpOperationalOrderStatus)
    ? normalized as ErpOperationalOrderStatus
    : ErpOperationalOrderStatus.UNKNOWN;
};


const referenceCodeKeys: Record<string, string[]> = {
  priceTables: ["TABELA", "CODTABELA", "COD_TABELA", "ID_TABELA", "TABELA_PRECO", "code", "codigo", "CODIGO", "id", "ID", "value"],
  operations: ["CODOPER", "OPERACAO", "COD_OPERACAO", "code", "codigo", "CODIGO", "id", "ID", "value"],
  receivingConditions: ["CODCONDREC", "CONDICAO", "COD_CONDICAO", "CODIGO", "code", "codigo", "id", "ID", "value"],
  paymentMethods: ["FORMA", "CODFORMA", "COD_FORMA", "CODIGO", "code", "codigo", "id", "ID", "value"],
};

async function assertReferenceCode(scope: "priceTables" | "operations" | "receivingConditions" | "paymentMethods", code: string, message: string) {
  const normalizedCode = normalizeErpParameterCode(code);
  const stored = await prisma.appConfig.findUnique({
    where: { key: `erp.ultrafv3.${scope}` },
    select: { value: true },
  });
  if (!stored?.value) return;
  try {
    const rows = toArray(JSON.parse(stored.value));
    if (!rows.length) return;
    const matchedRow = rows.find((row) => {
      if (!row || typeof row !== "object") return false;
      return normalizeErpParameterCode(pickFirstString(row as Record<string, unknown>, referenceCodeKeys[scope])) === normalizedCode;
    }) as Record<string, unknown> | undefined;

    if (!matchedRow) {
      throw Object.assign(new Error(message), { status: 400 });
    }

    if (!isErpReferenceEligible(scope, matchedRow)) {
      const scopeLabel = scope === "operations" ? "Operação" : scope === "receivingConditions" ? "Condição de recebimento" : scope === "paymentMethods" ? "Forma de pagamento" : "Referência";
      throw Object.assign(
        new Error(`${scopeLabel} não autorizada para uso no CRM (código ${code}).`),
        { status: 400 }
      );
    }
  } catch (error) {
    if (error instanceof Error && (error as any).status) throw error;
  }
}

const extractErpOrderNumber = (payload: unknown) => {
  const keys = [
    "PEDIDO_ID",
    "PEDIDO_NUMERO",
    "NUMERO_PEDIDO_ERP",
    "NUM_PEDIDO_ERP",
    "NROPEDIDO",
    "NR_PEDIDO",
    "CODPEDIDO",
    "COD_PEDIDO",
    "ID_PEDIDO",
    "idPedido",
    "pedidoId",
    "numeroPedidoErp",
    "erpOrderNumber",
    "orderNumber",
    "pedido",
    "PEDIDO",
  ];
  const visit = (value: unknown, depth = 0): string | null => {
    if (!value || typeof value !== "object" || depth > 4) return null;
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = visit(item, depth + 1);
        if (found) return found;
      }
      return null;
    }
    const record = value as Record<string, unknown>;
    const direct = keys
      .map((key) => record[key])
      .find((candidate) =>
        ["string", "number", "bigint"].includes(typeof candidate) &&
        String(candidate).trim() !== "",
      );
    if (direct !== undefined) return String(direct).trim();
    for (const nestedKey of ["data", "response", "result", "retorno", "Retorno", "order", "pedido"]) {
      const found = visit(record[nestedKey], depth + 1);
      if (found) return found;
    }
    return null;
  };
  return visit(payload);
};

const getFunctionalOrderErrorMessage = (payload: unknown): string | null => {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  const explicitSuccess = pickFirstString(record, ["success", "sucesso", "OK", "ok", "SUCCESS", "SUCESSO"]).toLowerCase();
  const statusText = pickFirstString(record, ["status", "STATUS", "situacao", "SITUACAO", "resultado", "RESULTADO"]).toLowerCase();
  const errorText = toUsefulText(record.error)
    || toUsefulText(record.erro)
    || toUsefulText(record.ERROR)
    || toUsefulText(record.ERRO)
    || toUsefulText(record.errors)
    || toUsefulText(record.ERROS);
  if (explicitSuccess && /^(false|0|n|nao|não)$/.test(explicitSuccess)) {
    return errorText || "UltraFV3 retornou sucesso=false no corpo da resposta.";
  }
  if (statusText && /(erro|error|falha|failed|rejeit)/i.test(statusText)) {
    return errorText || `UltraFV3 retornou status funcional de erro: ${statusText}.`;
  }
  if (errorText) return errorText;
  for (const nestedKey of ["data", "response", "result", "retorno", "Retorno"]) {
    const nestedError = getFunctionalOrderErrorMessage(record[nestedKey]);
    if (nestedError) return nestedError;
  }
  return null;
};

const isUncertainErpOrderFailure = (sync: Pick<Prisma.ErpOrderSyncGetPayload<{}>, "syncErrors" | "erpResponse" | "status">) => {
  if (sync.status === ErpOrderSyncStatus.pending) return true;
  const text = JSON.stringify(sanitizeUltraValue(sync.syncErrors ?? sync.erpResponse ?? {}));
  return /(\"status\":504|timeout|Timeout|fora do ar|inacessível|unavailable|ECONNRESET|network|AbortError|TimeoutError)/i.test(text);
};

type SalesmanOrderSequenceDiagnostics = {
  endpoint: "/salesmen";
  sellerId: string;
  sellerName: string;
  sellerErpCode: string;
  sellerErpCodeNormalized: string;
  authContext: "seller" | "global" | "seller_reference";
  receivedSalesmenCount: number;
  firstSellerCodesReceived: string[];
  availableSellerCodeFields: string[];
  hasNumeroPedido: boolean;
  numeroPedidoPathUsed: string | null;
  matchedSalesmanFound: boolean;
  matchedSalesmanCode: string | null;
  matchedSalesmanCodeField: string | null;
  matchedSalesmanName: string | null;
  matchedSalesmanLogin: string | null;
  matchedSalesmanFields: string[];
  operatorFound: boolean;
  operatorFieldUsed: string | null;
  comparisonMode: "exact" | "normalized" | null;
};

type SalesmanOrderSequenceResolution = {
  numPedido: string;
  operatorCode: string;
  diagnostics: SalesmanOrderSequenceDiagnostics;
};

type SalesmanOrderSequenceContext = {
  sellerId: string;
  sellerName: string;
  sellerErpCode: string;
  authContext: SalesmanOrderSequenceDiagnostics["authContext"];
};


const SALESMAN_CODE_KEYS = [
  "CODVENDEDOR",
  "VENDEDOR",
  "code",
  "erpCode",
  "sellerCode",
  "salesmanCode",
  "vendedorCodigo",
  "codigo",
  "CODIGO",
  "codVendedor",
  "COD_VENDEDOR",
  "CODVEN",
];
const SALESMAN_NUM_PEDIDO_KEYS = ["NUMERO_PEDIDO", "NUM_PEDIDO", "numPedido", "numeroPedido"];
const SALESMEN_ORDER_NUMBER_DEBUG_KEYS = ["NUMERO_PEDIDO", "NUMPEDIDO", "NUM_PEDIDO", "NUMPED"];
const SALESMAN_OPERATOR_KEYS = [
  "OPERADOR",
  "CODOPERADOR",
  "COD_OPERADOR",
  "CODIGO_OPERADOR",
  "operator",
  "operador",
  "operatorCode",
  "erpOperatorCode",
  "operadorCodigo",
  "codigoOperador",
];
const SALESMAN_NAME_KEYS = [
  "NOME",
  "nome",
  "name",
  "description",
  "fullName",
  "sellerName",
  "salesmanName",
  "razaoSocial",
];
const SALESMAN_DOCUMENT_KEYS = ["CPF", "CNPJ", "cpf", "cnpj", "document", "documentNumber", "cnpjCpf"];
const SALESMAN_LOGIN_KEYS = [
  "LOGIN",
  "login",
  "USUARIO",
  "usuario",
  "USERNAME",
  "username",
  "email",
  "EMAIL",
  ...SALESMAN_DOCUMENT_KEYS,
];


const getErpLoginType = (value: unknown) => {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length === 11) return "cpf";
  if (digits.length === 14) return "cnpj";
  return String(value ?? "").trim() ? "usuario" : "ausente";
};

const normalizeErpLinkCodeForComparison = (value: unknown) => {
  const trimmed = String(value ?? "").trim();
  if (!trimmed) return "";
  const digitsOnly = trimmed.replace(/\D/g, "");
  if (digitsOnly && /^[0-9\s._/-]+$/.test(trimmed)) {
    const withoutLeadingZeros = digitsOnly.replace(/^0+/, "");
    return withoutLeadingZeros || "0";
  }
  return trimmed.toLowerCase();
};

const pickFirstStringWithKey = (payload: Record<string, unknown>, keys: string[]) => {
  for (const key of keys) {
    const value = payload[key];
    if (value !== undefined && value !== null && String(value).trim() !== "")
      return { value: String(value).trim(), key };
  }
  return { value: "", key: null as string | null };
};

const getSalesmanCodeMatch = (row: Record<string, unknown>, sellerErpCode: string) => {
  const expectedNormalized = normalizeErpLinkCodeForComparison(sellerErpCode);
  for (const key of SALESMAN_CODE_KEYS) {
    const value = row[key];
    if (value === undefined || value === null || String(value).trim() === "") continue;
    const raw = String(value).trim();
    if (raw === sellerErpCode) return { matched: true, code: raw, field: key, mode: "exact" as const };
    if (normalizeErpLinkCodeForComparison(raw) === expectedNormalized)
      return { matched: true, code: raw, field: key, mode: "normalized" as const };
  }
  return { matched: false, code: null, field: null, mode: null };
};

const collectSalesmanCodeFields = (rows: unknown[]) => Array.from(new Set(rows.flatMap((row) => {
  if (!row || typeof row !== "object" || Array.isArray(row)) return [] as string[];
  const payload = row as Record<string, unknown>;
  return SALESMAN_CODE_KEYS.filter((key) => payload[key] !== undefined && payload[key] !== null && String(payload[key]).trim() !== "");
}))).slice(0, 20);

const collectFirstSalesmanCodes = (rows: unknown[]) => rows
  .slice(0, 10)
  .map((row) => row && typeof row === "object" && !Array.isArray(row) ? pickFirstString(row as Record<string, unknown>, SALESMAN_CODE_KEYS) : "")
  .filter(Boolean);

const getNestedRecord = (payload: unknown, path: string[]) => {
  let current: unknown = payload;
  for (const key of path) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return null;
    current = (current as Record<string, unknown>)[key];
  }
  return current && typeof current === "object" && !Array.isArray(current)
    ? (current as Record<string, unknown>)
    : null;
};

export type RequestedSalesmanContext = { sellerErpCode: string };
export type ResolvedSalesmenOrderContext = { numeroPedido: string; operador: number; codVendedor: number; selectedPath: string };

export function normalizeUltraFv3OrderNumber(value: unknown): string {
  if (typeof value !== "string" && typeof value !== "number") return "";
  const text = String(value).trim();
  const parsed = Number(text);
  if (!NUM_PEDIDO_PATTERN.test(text) || !Number.isSafeInteger(parsed) || parsed <= 0) return "";
  if (text.length > 1 && text.startsWith("0")) return "";
  return text;
}

const visitSalesmenRecords = (node: unknown, path: string, output: Array<{ path: string; record: Record<string, unknown> }>, depth = 0) => {
  if (depth > 5 || node === null || node === undefined) return;
  if (Array.isArray(node)) {
    node.forEach((item, index) => visitSalesmenRecords(item, `${path}[${index}]`, output, depth + 1));
    return;
  }
  if (typeof node !== "object") return;
  const record = node as Record<string, unknown>;
  const hasSalesmanFields = SALESMAN_NUM_PEDIDO_KEYS.some((key) => record[key] !== undefined)
    || SALESMAN_CODE_KEYS.some((key) => record[key] !== undefined)
    || SALESMAN_OPERATOR_KEYS.some((key) => record[key] !== undefined);
  if (hasSalesmanFields) output.push({ path, record });
  const envelopeNumeroPedido = pickFirstString(record, SALESMAN_NUM_PEDIDO_KEYS);
  if (envelopeNumeroPedido && Array.isArray(record.SALESMAN)) {
    record.SALESMAN.forEach((item, index) => {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        output.push({ path: `${path}.SALESMAN[${index}]`, record: { NUMERO_PEDIDO: envelopeNumeroPedido, ...(item as Record<string, unknown>) } });
      }
    });
  }
  for (const [key, value] of Object.entries(record)) {
    if (["data", "response", "SALESMAN", "salesmen", "items", "rows", "results", "content"].includes(key) || Array.isArray(value)) {
      visitSalesmenRecords(value, `${path}.${key}`, output, depth + 1);
    }
  }
};


const readPathForDiagnostics = (payload: unknown, path: string[]) => {
  let current: unknown = payload;
  for (const key of path) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
};

const getValueAtPath = (payload: unknown, path: string) => {
  if (path === "body") return payload;
  const segments = path
    .replace(/^body\.?/, "")
    .replace(/\[(\d+)\]/g, ".$1")
    .split(".")
    .filter(Boolean);
  let current: unknown = payload;
  for (const segment of segments) {
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index)) return undefined;
      current = current[index];
      continue;
    }
    if (!current || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
};

const collectSalesmenDebugFieldOccurrences = (node: unknown, path = "body", output: Array<{ path: string; field: string; type: string; value: unknown }> = [], depth = 0) => {
  if (depth > 8 || node === null || node === undefined) return output;
  if (Array.isArray(node)) {
    node.forEach((item, index) => collectSalesmenDebugFieldOccurrences(item, `${path}[${index}]`, output, depth + 1));
    return output;
  }
  if (typeof node !== "object") return output;
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (SALESMEN_ORDER_NUMBER_DEBUG_KEYS.includes(key)) {
      output.push({ path: `${path}.${key}`, field: key, type: Array.isArray(value) ? "array" : typeof value, value: sanitizeErpOrderPayload(value) });
    }
    if (value && (Array.isArray(value) || typeof value === "object")) collectSalesmenDebugFieldOccurrences(value, `${path}.${key}`, output, depth + 1);
  }
  return output;
};

const buildSalesmenPayloadInvestigationLog = (body: unknown, sellerErpCode: string, selectionError?: unknown) => {
  const records: Array<{ path: string; record: Record<string, unknown> }> = [];
  visitSalesmenRecords(body, "body", records);
  const candidates = records.map(({ path, record }) => {
    const numeroPedidoPick = pickFirstStringWithKey(record, SALESMAN_NUM_PEDIDO_KEYS);
    const operatorPick = pickFirstStringWithKey(record, SALESMAN_OPERATOR_KEYS);
    const codePick = pickFirstStringWithKey(record, SALESMAN_CODE_KEYS);
    const loginPick = pickFirstStringWithKey(record, SALESMAN_LOGIN_KEYS);
    const match = getSalesmanCodeMatch(record, sellerErpCode);
    const normalizedNumeroPedido = normalizeUltraFv3OrderNumber(numeroPedidoPick.value);
    return {
      path,
      matchedRequestedSeller: match.matched,
      matchField: match.field,
      matchMode: match.mode,
      CODVENDEDOR: codePick.value || null,
      CODVENDEDOR_field: codePick.key,
      OPERADOR: operatorPick.value || null,
      OPERADOR_field: operatorPick.key,
      LOGIN: loginPick.value || null,
      LOGIN_field: loginPick.key,
      selectedNumeroPedidoRawField: numeroPedidoPick.key,
      selectedNumeroPedidoRawType: numeroPedidoPick.key ? typeof record[numeroPedidoPick.key] : "undefined",
      selectedNumeroPedidoRawValue: numeroPedidoPick.value || null,
      selectedNumeroPedidoNormalized: normalizedNumeroPedido || null,
      numeroPedidoDecision: normalizedNumeroPedido
        ? "valid_positive_integer"
        : numeroPedidoPick.value === ""
          ? "undefined_or_empty"
          : "invalid_zero_or_non_positive_or_non_integer_or_leading_zero",
      keys: Object.keys(record).slice(0, 120),
    };
  });
  const selectedSeller = candidates.find((candidate) => candidate.matchedRequestedSeller) ?? null;
  const selectedPath = selectedSeller?.path ?? null;
  return {
    requestedSeller: sellerErpCode,
    selectionError: selectionError instanceof Error ? { message: selectionError.message, code: (selectionError as { code?: unknown }).code ?? null, candidates: (selectionError as { candidates?: unknown }).candidates ?? null } : null,
    body: sanitizeErpOrderPayload(body),
    "body.data": sanitizeErpOrderPayload(readPathForDiagnostics(body, ["data"])),
    "body.data.data": sanitizeErpOrderPayload(readPathForDiagnostics(body, ["data", "data"])),
    "body.response": sanitizeErpOrderPayload(readPathForDiagnostics(body, ["response"])),
    "body.response.data": sanitizeErpOrderPayload(readPathForDiagnostics(body, ["response", "data"])),
    SALESMAN: sanitizeErpOrderPayload(readPathForDiagnostics(body, ["SALESMAN"])),
    orderNumberFieldOccurrences: collectSalesmenDebugFieldOccurrences(body),
    hasAnyRequestedNumeroPedidoField: collectSalesmenDebugFieldOccurrences(body).length > 0,
    selectedSeller,
    selectedPath,
    selectedSellerPayload: selectedPath ? sanitizeErpOrderPayload(getValueAtPath(body, selectedPath)) : null,
    selectedNumeroPedido: selectedSeller?.selectedNumeroPedidoNormalized ?? null,
    selectedNumeroPedidoRawValue: selectedSeller?.selectedNumeroPedidoRawValue ?? null,
    candidates,
    payloadInteiroRecebido: sanitizeErpOrderPayload(body),
    explicitNumeroPedidoAbsence: collectSalesmenDebugFieldOccurrences(body).length === 0 ? "payload does not contain NUMERO_PEDIDO, NUMPEDIDO, NUM_PEDIDO or NUMPED" : null,
  };
};

export function resolveSalesmenOrderContext(response: unknown, requestedSeller: RequestedSalesmanContext): ResolvedSalesmenOrderContext {
  const records: Array<{ path: string; record: Record<string, unknown> }> = [];
  visitSalesmenRecords(response, "body", records);
  const candidates = records.map(({ path, record }) => {
    const numeroPedidoPick = pickFirstStringWithKey(record, SALESMAN_NUM_PEDIDO_KEYS);
    const operatorPick = pickFirstStringWithKey(record, SALESMAN_OPERATOR_KEYS);
    const codePick = pickFirstStringWithKey(record, SALESMAN_CODE_KEYS);
    return { path, numeroPedido: normalizeUltraFv3OrderNumber(numeroPedidoPick.value), operador: operatorPick.value, codVendedor: codePick.value, match: getSalesmanCodeMatch(record, requestedSeller.sellerErpCode) };
  });
  const valid = candidates.filter((candidate) => candidate.operador && candidate.codVendedor && candidate.match.matched);
  const exact = valid.filter((candidate) => candidate.match.mode === "exact");
  const dedupeSalesmanCandidates = (items: typeof candidates) => {
    const byKey = new Map<string, (typeof candidates)[number]>();
    for (const candidate of items) {
      const key = `${candidate.path}:${candidate.codVendedor}:${candidate.operador}`;
      const previous = byKey.get(key);
      if (!previous || (!previous.numeroPedido && candidate.numeroPedido)) byKey.set(key, candidate);
    }
    return Array.from(byKey.values());
  };
  const selectedPool = dedupeSalesmanCandidates(exact.length ? exact : valid);
  const protocolCandidates = candidates.map((candidate) => ({
    path: candidate.path,
    rawNumeroPedido: pickFirstStringWithKey(candidate.path ? (records.find((entry) => entry.path === candidate.path)?.record ?? {}) : {}, SALESMAN_NUM_PEDIDO_KEYS).value || null,
    normalizedNumeroPedido: candidate.numeroPedido || null,
    codVendedor: candidate.codVendedor || null,
    operador: candidate.operador || null,
    matched: candidate.match.matched,
    matchMode: candidate.match.mode,
  }));
  if (env.ultraFv3ProtocolInvestigationEnabled) {
    logApiEvent("WARN", "[UltraFV3 PROTOCOL PARSER CANDIDATES]", {
      requestedSeller: requestedSeller.sellerErpCode,
      recordsCount: records.length,
      candidates: protocolCandidates,
      validCandidates: valid.map((candidate) => ({ path: candidate.path, numeroPedido: candidate.numeroPedido, codVendedor: candidate.codVendedor, operador: candidate.operador, matchMode: candidate.match.mode })),
      exactCandidates: exact.map((candidate) => ({ path: candidate.path, numeroPedido: candidate.numeroPedido, codVendedor: candidate.codVendedor, operador: candidate.operador })),
      selectedPoolSize: selectedPool.length,
      selectedPath: selectedPool.length === 1 ? selectedPool[0]?.path ?? null : null,
      finalNumPedido: selectedPool.length === 1 ? selectedPool[0]?.numeroPedido ?? null : null,
    });
  }
  if (selectedPool.length !== 1) {
    throw Object.assign(new Error(selectedPool.length ? "erp_ambiguous_salesman" : "erp_salesman_not_found"), {
      code: selectedPool.length ? "erp_ambiguous_salesman" : "erp_salesman_not_found",
      candidates: protocolCandidates,
    });
  }
  const selected = selectedPool[0];
  return { numeroPedido: selected.numeroPedido, operador: Number(selected.operador), codVendedor: Number(selected.codVendedor), selectedPath: selected.path };
}

export function buildSalesmenDiagnostic(response: unknown, requestedSeller: RequestedSalesmanContext, httpStatus = 200) {
  const records: Array<{ path: string; record: Record<string, unknown> }> = [];
  visitSalesmenRecords(response, "body", records);
  let selected: ResolvedSalesmenOrderContext | null = null;
  let selectionReason = "not_selected";
  try {
    selected = resolveSalesmenOrderContext(response, requestedSeller);
    selectionReason = "matched_requested_seller";
  } catch (error) {
    selectionReason = error instanceof Error ? error.message : "selection_failed";
  }
  const root = response && typeof response === "object" ? response as Record<string, unknown> : null;
  const data = root && root.data && typeof root.data === "object" && !Array.isArray(root.data) ? root.data as Record<string, unknown> : null;
  return {
    httpStatus,
    rootType: Array.isArray(response) ? "array" : typeof response,
    rootKeys: root && !Array.isArray(root) ? Object.keys(root).slice(0, 40) : [],
    dataKeys: data ? Object.keys(data).slice(0, 40) : [],
    recordsCount: records.length,
    requestedSeller: requestedSeller.sellerErpCode,
    candidatePaths: records.slice(0, 50).map(({ path, record }) => ({
      path,
      keys: Object.keys(record).slice(0, 60),
      codVendedor: pickFirstString(record, SALESMAN_CODE_KEYS) || null,
      codVendedorType: typeof record[SALESMAN_CODE_KEYS.find((key) => record[key] !== undefined) || ""],
      operador: pickFirstString(record, SALESMAN_OPERATOR_KEYS) || null,
      operadorType: typeof record[SALESMAN_OPERATOR_KEYS.find((key) => record[key] !== undefined) || ""],
      numeroPedido: pickFirstString(record, SALESMAN_NUM_PEDIDO_KEYS) || null,
      numeroPedidoType: typeof record[SALESMAN_NUM_PEDIDO_KEYS.find((key) => record[key] !== undefined) || ""],
    })),
    selectedPath: selected?.selectedPath ?? null,
    selectedNumeroPedido: selected?.numeroPedido ?? null,
    selectionReason,
  };
}

const resolveSalesmenPayload = (body: unknown, sellerErpCode: string) => {
  const records: Array<{ path: string; record: Record<string, unknown> }> = [];
  visitSalesmenRecords(body, "body", records);
  const context = resolveSalesmenOrderContext(body, { sellerErpCode });
  return { numeroPedido: context.numeroPedido, numeroPedidoPathUsed: `${context.selectedPath}.NUMERO_PEDIDO`, salesmen: records.map((entry) => entry.record), selectedPath: context.selectedPath };
};

async function loadSalesmenBody(options: { forceRefresh?: boolean; credentials?: UltraFv3Credentials; correlationId?: string } = {}) {
  if (!options.credentials) {
    const stored = options.forceRefresh
      ? null
      : await prisma.appConfig.findUnique({
          where: { key: SALESMEN_CONFIG_KEY },
          select: { value: true },
        });
    if (stored?.value) {
      try {
        return JSON.parse(stored.value) as unknown;
      } catch {
        // fall back to UltraFV3
      }
    }

    const response = await ultraFv3Client.request<unknown>(SALESMEN_ORDER_SEQUENCE_ENDPOINT, { correlationId: options.correlationId, timeoutMs: SALESMEN_ORDER_SEQUENCE_TIMEOUT_MS });
    await prisma.appConfig.upsert({
      where: { key: SALESMEN_CONFIG_KEY },
      update: { value: JSON.stringify(response) },
      create: { key: SALESMEN_CONFIG_KEY, value: JSON.stringify(response) },
    });
    return response;
  }

  const response = await requestUltraFv3ReadOnlyWithCredentialsRetry<unknown>(SALESMEN_ORDER_SEQUENCE_ENDPOINT, options.credentials, options.correlationId || randomUUID(), 1, SALESMEN_ORDER_SEQUENCE_TIMEOUT_MS);
  await prisma.appConfig.upsert({
    where: { key: SALESMEN_CONFIG_KEY },
    update: { value: JSON.stringify(response) },
    create: { key: SALESMEN_CONFIG_KEY, value: JSON.stringify(response) },
  });
  return response;
}

async function resolveSalesmanOrderSequenceUnsafe(context: SalesmanOrderSequenceContext, credentials: UltraFv3Credentials, correlationId: string): Promise<SalesmanOrderSequenceResolution> {
  const body = await loadSalesmenBody({ forceRefresh: true, credentials, correlationId });
  logApiEvent("INFO", "[ultrafv3/order] salesmen-payload-investigation", {
    correlationId,
    endpoint: SALESMEN_ORDER_SEQUENCE_ENDPOINT,
    sellerId: context.sellerId,
    sellerName: context.sellerName,
    sellerErpCode: context.sellerErpCode,
    ...buildSalesmenPayloadInvestigationLog(body, context.sellerErpCode),
  });
  let resolvedPayload: ReturnType<typeof resolveSalesmenPayload>;
  try {
    resolvedPayload = resolveSalesmenPayload(body, context.sellerErpCode);
  } catch (error) {
    logApiEvent("WARN", "[ultrafv3/order] salesmen-payload-investigation-before-invalid-order-number", {
      correlationId,
      endpoint: SALESMEN_ORDER_SEQUENCE_ENDPOINT,
      sellerId: context.sellerId,
      sellerName: context.sellerName,
      sellerErpCode: context.sellerErpCode,
      ...buildSalesmenPayloadInvestigationLog(body, context.sellerErpCode, error),
    });
    throw error;
  }
  const { numeroPedido, numeroPedidoPathUsed, salesmen, selectedPath } = resolvedPayload;
  const matchedEntry = salesmen
    .map((row) => {
      if (!row || typeof row !== "object" || Array.isArray(row)) return { row: null, match: { matched: false, code: null, field: null, mode: null } };
      return { row: row as Record<string, unknown>, match: getSalesmanCodeMatch(row as Record<string, unknown>, context.sellerErpCode) };
    })
    .find((entry) => entry.match.matched);
  const matchedSalesman = matchedEntry?.row ?? null;
  const operatorPick = matchedSalesman
    ? pickFirstStringWithKey(matchedSalesman, SALESMAN_OPERATOR_KEYS)
    : { value: "", key: null };
  const namePick = matchedSalesman
    ? pickFirstStringWithKey(matchedSalesman, SALESMAN_NAME_KEYS)
    : { value: "", key: null };
  const loginPick = matchedSalesman
    ? pickFirstStringWithKey(matchedSalesman, SALESMAN_LOGIN_KEYS)
    : { value: "", key: null };
  const operatorCode = operatorPick.value;
  const validNumeroPedido = normalizeUltraFv3OrderNumber(numeroPedido);
  const diagnostics: SalesmanOrderSequenceDiagnostics = {
    endpoint: SALESMEN_ORDER_SEQUENCE_ENDPOINT,
    sellerId: context.sellerId,
    sellerName: context.sellerName,
    sellerErpCode: context.sellerErpCode,
    sellerErpCodeNormalized: normalizeErpLinkCodeForComparison(context.sellerErpCode),
    authContext: context.authContext,
    receivedSalesmenCount: salesmen.length,
    firstSellerCodesReceived: collectFirstSalesmanCodes(salesmen),
    availableSellerCodeFields: collectSalesmanCodeFields(salesmen),
    hasNumeroPedido: Boolean(validNumeroPedido),
    numeroPedidoPathUsed: selectedPath ? `${selectedPath}.NUMERO_PEDIDO` : numeroPedidoPathUsed,
    matchedSalesmanFound: Boolean(matchedSalesman),
    matchedSalesmanCode: matchedEntry?.match.code ?? null,
    matchedSalesmanCodeField: matchedEntry?.match.field ?? null,
    matchedSalesmanName: namePick.value || null,
    matchedSalesmanLogin: loginPick.value || null,
    matchedSalesmanFields: matchedSalesman ? Object.keys(matchedSalesman).slice(0, 60) : [],
    operatorFound: Boolean(operatorCode),
    operatorFieldUsed: operatorPick.key,
    comparisonMode: matchedEntry?.match.mode ?? null,
  };
  logApiEvent(validNumeroPedido && matchedSalesman && operatorCode ? "INFO" : "WARN", "[ultrafv3/order] order-number-selected", diagnostics);
  return { numPedido: validNumeroPedido, operatorCode, diagnostics };
}

async function resolveSalesmanOrderSequence(context: SalesmanOrderSequenceContext, credentials: UltraFv3Credentials, correlationId: string): Promise<SalesmanOrderSequenceResolution> {
  return erpOrderNumPedidoMutex.runExclusive(async () => {
    logApiEvent("INFO", "[ultrafv3/order] lock-acquired", {
      sellerId: context.sellerId,
      sellerName: context.sellerName,
      sellerErpCode: context.sellerErpCode,
      authContext: context.authContext,
      correlationId,
      endpoint: SALESMEN_ORDER_SEQUENCE_ENDPOINT,
    });
    try {
      return await resolveSalesmanOrderSequenceUnsafe(context, credentials, correlationId);
    } finally {
      logApiEvent("INFO", "[ultrafv3/order] lock-released", {
        sellerId: context.sellerId,
        sellerName: context.sellerName,
        sellerErpCode: context.sellerErpCode,
        authContext: context.authContext,
        correlationId,
        endpoint: SALESMEN_ORDER_SEQUENCE_ENDPOINT,
      });
    }
  });
}

async function createErpOrderFromOpportunityUnsafe(
  opportunity: OpportunityForErpOrder,
  rawParams: OrderParameterCodes,
  correlationId: string,
) {
  if (!opportunity.client.tenantId) {
    throw Object.assign(new Error("Tenant do cliente não comprovado; criação do pedido ERP bloqueada."), { status: 409 });
  }
  const tenantId = opportunity.client.tenantId;
  const routeStageStartedAt = Date.now();
  const params = normalizeErpOrderParameterCodes(rawParams);
  const parameterDiagnostics = getErpOrderParameterDiagnostics(rawParams);
  const missingParameter = Object.entries(params).find(
    ([key, value]) => !["simulateOnly", "erpOrderObservation"].includes(key) && !value,
  );
  if (missingParameter)
    throw Object.assign(new Error(`Payload inválido: código ERP ausente em ${missingParameter[0]}.`), {
      status: 422,
      parameterDiagnostics,
    });

  if (opportunity.stage !== "ganho")
    throw Object.assign(
      new Error("Operação inválida: apenas oportunidades na etapa Ganha podem gerar pedido ERP."),
      { status: 400 },
    );

  const clientPayload = opportunity.client as Record<string, unknown>;
  const rawClientPayload = clientPayload.rawPayload && typeof clientPayload.rawPayload === "object"
    ? (clientPayload.rawPayload as Record<string, unknown>)
    : {};
  const clientErpCode = pickFirstString(clientPayload, ["code", "erpCode", "externalCode", "erpClientCode"])
    || pickFirstString(rawClientPayload, ["PARCEIRO", "CODPARCEIRO", "CODCLIENTE", "code", "erpCode", "codigo", "CODIGO", "partnerCode"]);
  const numericClientErpCode = toUltraNumber(clientErpCode);
  if (!clientErpCode)
    throw Object.assign(new Error(`Cliente sem código ERP para gerar pedido. opportunityId=${opportunity.id}; campos disponíveis: code=${String((opportunity.client as Record<string, unknown>).code || "")}, raw.PARCEIRO=${String(rawClientPayload.PARCEIRO || "")}, raw.CODPARCEIRO=${String(rawClientPayload.CODPARCEIRO || "")}, raw.CODCLIENTE=${String(rawClientPayload.CODCLIENTE || "")}. Sugestão: sincronizar /partners novamente (bug de sync se continuar vazio).`), { status: 400 });

  const sellerErpCode = opportunity.ownerSeller.erpCode?.trim();
  const operatorCode = opportunity.ownerSeller.erpOperatorCode?.trim();
  const sellerFv3Username = opportunity.ownerSeller.erpLoginUsername?.trim();
  if (!sellerErpCode)
    throw Object.assign(new Error("Vendedor sem vínculo ERP: informe o CODVENDEDOR no cadastro do usuário."), {
      status: 400,
    });
  if (!sellerFv3Username || !opportunity.ownerSeller.erpLoginPasswordEncrypted)
    throw Object.assign(new Error("Vendedor sem Login FV3/Senha FV3: configure as credenciais UltraFV3 no cadastro do usuário antes de gerar pedido ERP."), {
      status: 400,
    });
  const sellerCredentials = {
    username: sellerFv3Username,
    password: decryptErpCredential(opportunity.ownerSeller.erpLoginPasswordEncrypted),
  };
  if (!opportunity.items.length)
    throw Object.assign(new Error("Operação inválida: oportunidade sem itens para envio ao ERP."), {
      status: 400,
    });
  if (opportunity.items.some((item) => !item.erpProductCode?.trim()))
    throw Object.assign(new Error("Payload inválido: há item sem código ERP."), { status: 400 });
  const itemWithoutProductClass = opportunity.items.find((item) => !resolveOrderItemProductClassCode(item));
  if (itemWithoutProductClass)
    throw Object.assign(new Error(`Payload inválido: item ${itemWithoutProductClass.lineNumber} sem classificação ERP (CODPRODUTO_CLAS). Produto ${itemWithoutProductClass.productNameSnapshot} / Linha ${itemWithoutProductClass.lineNumber} · ${itemWithoutProductClass.unit || "sem unidade"}. Confirme a classificação sincronizada antes de enviar ao UltraFV3.`), { status: 400 });
  if (opportunity.items.some((item) => !item.unit?.trim()))
    throw Object.assign(new Error("Payload inválido: há item sem unidade de medida."), {
      status: 400,
    });
  if (opportunity.items.some((item) => Number(item.unitPrice) <= 0 || Number(item.netTotal) <= 0))
    throw Object.assign(new Error("Payload inválido: pedido ERP bloqueado por item com preço zerado."), {
      status: 400,
    });
  try {
    await assertReferenceCode("priceTables", params.priceTableCode, "Tabela preço inválida para emissão ERP.");
    await assertReferenceCode("operations", params.operationCode, "Operação inválida para emissão ERP.");
    await assertReferenceCode("receivingConditions", params.receivingConditionCode, "Condição de recebimento inválida para emissão ERP.");
    await assertReferenceCode("paymentMethods", params.paymentMethodCode, "Forma de pagamento inválida para emissão ERP.");
  } catch (error) {
    if (error instanceof Error) Object.assign(error, { parameterDiagnostics });
    throw error;
  }

  const now = new Date();
  const expectedDeliveryDate = parseIsoDateOnlyAsUtc(params.expectedDeliveryDate);
  if (!expectedDeliveryDate)
    throw Object.assign(new Error("Payload inválido: Data prevista de entrega obrigatória no formato YYYY-MM-DD."), { status: 400, parameterDiagnostics });
  // Política comercial: mesma tabela dos itens e todo item no preço atual do ERP, antes de reservar número ou chamar o ERP.
  await assertOpportunityItemsMatchErp(opportunity, params.priceTableCode);
  const pedidoIdImportacao = randomUUID();
  const operationContext = {
    opportunityId: opportunity.id,
    sellerId: opportunity.ownerSeller.id,
    sellerErpCode,
    operatorCode,
    authMode: "seller",
    orderParameterCodes: {
      paymentMethodCode: params.paymentMethodCode,
      receivingConditionCode: params.receivingConditionCode,
      priceTableCode: params.priceTableCode,
      branchCode: params.branchCode,
      operationCode: params.operationCode,
    },
    hasErpOrderObservation: Boolean(params.erpOrderObservation),
  };
  logApiEvent(
    "INFO",
    "[erp order] validating UltraFV3 order before submission",
    operationContext,
  );

  await ultraFv3Client.authenticateWithCredentials(sellerCredentials);
  logErpOrderRouteStage("[ERP ORDER BEFORE SALESMEN]", {
    correlationId,
    opportunityId: opportunity.id,
    userId: opportunity.ownerSeller.id,
    routeStage: "before-salesmen",
    startedAt: routeStageStartedAt,
    pedidoIdImportacao,
    endpoint: SALESMEN_ORDER_SEQUENCE_ENDPOINT,
  });
  logApiEvent("INFO", "[ultrafv3/order] salesmen-request-start", {
    ...operationContext,
    correlationId: pedidoIdImportacao,
    routeCorrelationId: correlationId,
    endpoint: SALESMEN_ORDER_SEQUENCE_ENDPOINT,
  });
  const sequenceResolution = await resolveSalesmanOrderSequence({
    sellerId: opportunity.ownerSeller.id,
    sellerName: opportunity.ownerSeller.name,
    sellerErpCode,
    authContext: "seller",
  }, sellerCredentials, pedidoIdImportacao);
  logErpOrderRouteStage("[ERP ORDER AFTER SALESMEN]", {
    correlationId,
    opportunityId: opportunity.id,
    userId: opportunity.ownerSeller.id,
    routeStage: "after-salesmen",
    startedAt: routeStageStartedAt,
    pedidoIdImportacao,
    endpoint: SALESMEN_ORDER_SEQUENCE_ENDPOINT,
  }, {
    salesmenDiagnostics: sequenceResolution.diagnostics,
  });
  const salesmenNumPedido = String(sequenceResolution.numPedido || "");
  const effectiveOperatorCode = sequenceResolution.operatorCode || operatorCode;
  const numericSellerErpCode = Number(sellerErpCode);
  const numericOperatorCode = Number(effectiveOperatorCode);
  const erpLoginType = getErpLoginType(sellerFv3Username);
  const oldPessoaTypeConflictDetected = erpLoginType === "cpf" && /cnpj|pessoa\s*juri/i.test(JSON.stringify(sanitizeUltraValue(opportunity.ownerSeller)));
  const operatorResolutionDiagnostics = {
    userId: opportunity.ownerSeller.id,
    sellerName: opportunity.ownerSeller.name,
    sellerErpCode,
    erpLoginType,
    crmOperator: operatorCode || null,
    salesmenOperator: sequenceResolution.operatorCode || null,
    salesmenNumPedido: salesmenNumPedido || null,
    resolvedOperator: effectiveOperatorCode || null,
    resolvedNumPedido: null,
    matchedBy: sequenceResolution.diagnostics.matchedSalesmanFound ? sequenceResolution.diagnostics.matchedSalesmanCodeField : null,
    oldPessoaTypeConflictDetected,
    authContext: sequenceResolution.diagnostics.authContext,
    reason: sequenceResolution.operatorCode
      ? "salesmen_operator"
      : operatorCode
        ? "crm_operator_fallback"
        : "missing_operator",
  };
  logApiEvent("INFO", "[erp order] resolved seller ERP operator/sequence", operatorResolutionDiagnostics);
  if (!effectiveOperatorCode || !sequenceResolution.diagnostics.matchedSalesmanFound || !Number.isFinite(numericSellerErpCode) || !Number.isFinite(numericOperatorCode)) {
    const diagnostics = { ...sequenceResolution.diagnostics, operatorResolution: operatorResolutionDiagnostics };
    const message = !diagnostics.matchedSalesmanFound
      ? `Vendedor ERP ${sellerErpCode} não retornou no /salesmen para a credencial utilizada.`
      : !effectiveOperatorCode
        ? `Vendedor ${sellerErpCode} sem operador ERP configurado no CRM e no UltraFV3.`
        : `Vínculo ERP inválido para vendedor ${sellerErpCode}.`;
    logApiEvent("WARN", "[erp order] seller ERP operator resolution blocked order", {
      ...operatorResolutionDiagnostics,
      reason: !diagnostics.matchedSalesmanFound
        ? "salesman_not_found"
        : !effectiveOperatorCode
          ? "missing_operator"
          : "invalid_numeric_codes",
    });
    throw Object.assign(
      new Error(message),
      { status: 400, diagnostics, endpoint: SALESMEN_ORDER_SEQUENCE_ENDPOINT },
    );
  }
  const itens = opportunity.items.map((item, index) => {
    const unitFields = resolveOrderItemUnitFields(item);
    return {
      PEDIDO_ID: null,
      ITEM: index + 1,
      CODPRODUTO: toUltraNumber(item.erpProductCode),
      CODPRODUTO_CLAS: toUltraNumber(resolveOrderItemProductClassCode(item)),
      QTD_PEDIDO: Number(item.quantity),
      PRECO: Number(item.unitPrice),
      PRECO_LISTA: Number(item.unitPrice),
      VALOR_BRUTO: roundMoney(Number(item.grossTotal || 0)),
      VALOR_ACRESCIMO: 0,
      VALOR_DESCONTO: roundMoney(Number(item.discountTotal || 0)),
      VALOR_LIQUIDO: roundMoney(Number(item.netTotal || 0)),
      DESCRICAO_UNMED: unitFields.DESCRICAO_UNMED,
      UND_MEDIDA: unitFields.UND_MEDIDA,
      QTD_UNMED: 1,
      PESO_EMBALAGEM: 0,
      PESO_PRODUTO: null,
      MOTIVO_CANCELAMENTO: "",
      OBS: "",
      VALOR_ICMS_DESON: 0,
      ICMS_DESON_DESCTO_FINANCEIRO: "N",
      DESCRICAO_CLASSIFICACAO: resolveOrderItemProductClassDescription(item),
    };
  });
  const classificationDiagnostics = itens.map((item) => ({
    ITEM: item.ITEM,
    CODPRODUTO: item["CODPRODUTO"],
    CODPRODUTO_CLAS: item["CODPRODUTO_CLAS"],
    descricaoClassificacao: item.DESCRICAO_CLASSIFICACAO,
    unidadeEnviada: item["UND_MEDIDA"],
    descricaoUnidadeEnviada: item.DESCRICAO_UNMED,
  }));

  const valorBruto = roundMoney(opportunity.items.reduce((sum, item) => sum + Number(item.grossTotal || 0), 0));
  const valorDesconto = roundMoney(opportunity.items.reduce((sum, item) => sum + Number(item.discountTotal || 0), 0));
  const valorLiquido = roundMoney(opportunity.items.reduce((sum, item) => sum + Number(item.netTotal || 0), 0));
  const qtdPedido = roundMoney(opportunity.items.reduce((sum, item) => sum + Number(item.quantity || 0), 0));

  const buildOrderPayload = (reservedNumPedido: string): UltraFv3OrderPayload => ({
    PEDIDO_ID: null,
    PARCEIRO: numericClientErpCode,
    NUM_PEDIDO: String(reservedNumPedido),
    DATA_PEDIDO: formatDateDot(now),
    DATA_PREV_ENTREGA: formatDateDot(expectedDeliveryDate),
    VENDEDOR: numericSellerErpCode,
    OPERADOR: numericOperatorCode,
    CODOPER: toUltraNumber(params.operationCode),
    CODFILIAL: toUltraNumber(params.branchCode),
    TABELA_PRECO: toUltraNumber(params.priceTableCode),
    CODCONDREC: toUltraNumber(params.receivingConditionCode),
    FORMA: toUltraNumber(params.paymentMethodCode),
    VALOR_BRUTO: valorBruto,
    VALOR_ACRESCIMO: 0,
    VALOR_DESCONTO: valorDesconto,
    VALOR_LIQUIDO: valorLiquido,
    QTD_PEDIDO: qtdPedido,
    PRIORIDADE: 9,
    TIPO_MOVIMENTO: "PEDIDO",
    PEDIDO_ID_IMPORTACAO: pedidoIdImportacao,
    DATA_CANCELAMENTO: "",
    OBS_PEDIDO: params.erpOrderObservation,
    OBSERVACAO_INTERNA: null,
    ITENS: itens.map(({ DESCRICAO_CLASSIFICACAO, ...item }) => item),
  });

  const validationPayload = buildOrderPayload(String(900_001));
  const payloadValidationErrors = validateUltraFv3OrderPayload(validationPayload);
  if (payloadValidationErrors.length) {
    throw Object.assign(new Error("Payload UltraFV3 /orders inválido; envio bloqueado antes de chamar o ERP."), {
      status: 422,
      errors: payloadValidationErrors,
      endpoint: "/orders",
      payload: sanitizeErpOrderPayload(validationPayload),
      parameterDiagnostics,
    });
  }

  if (params.simulateOnly) {
    const numPedido = validationPayload.NUM_PEDIDO;
    const payload = validationPayload;
    logApiEvent("INFO", "[erp order simulation] UltraFV3 order payload validated without submission", {
      ...operationContext,
      pedidoIdImportacao,
      numPedido,
    });
    return {
      id: `simulation-${pedidoIdImportacao}`,
      opportunityId: opportunity.id,
      sellerId: opportunity.ownerSeller.id,
      pedidoIdImportacao,
      numPedido,
      erpOrderNumber: null,
      status: ErpOrderSyncStatus.pending,
      orderStatus: null,
      payloadSent: toJson(payload),
      erpResponse: toJson({ simulation: true, message: "Payload validado em modo simulação ERP. Pedido real não enviado." }),
      syncErrors: null,
      lastStatusPayload: null,
      sentAt: null,
      statusSyncedAt: null,
      createdAt: now,
      updatedAt: now,
      salesmenDiagnostics: sequenceResolution.diagnostics,
      classificationDiagnostics,
    };
  }

  const transactionResult = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ERP_ORDER_ADVISORY_LOCK_NAMESPACE}::integer, hashtext(${opportunity.id})::integer)`;

    const existingSuccessfulSync = await tx.erpOrderSync.findFirst({
      where: {
        opportunityId: opportunity.id,
        status: ErpOrderSyncStatus.sent,
        NOT: { orderStatus: ErpOrderFulfillmentStatus.cancelado },
      },
      orderBy: [{ createdAt: "desc" }],
    });

    if (existingSuccessfulSync) {
      throw Object.assign(
        new Error(
          "Oportunidade já possui pedido ERP enviado com sucesso. Reenvio bloqueado para evitar duplicidade.",
        ),
        {
          status: 409,
          existingErpOrderSyncId: existingSuccessfulSync.id,
          pedidoIdImportacao: existingSuccessfulSync.pedidoIdImportacao,
        },
      );
    }

    const uncertainSync = await tx.erpOrderSync.findFirst({
      where: {
        opportunityId: opportunity.id,
        status: { in: [ErpOrderSyncStatus.pending, ErpOrderSyncStatus.error] },
      },
      include: { manualResolution: true },
      orderBy: [{ createdAt: "desc" }],
    });

    if (uncertainSync && isUncertainErpOrderFailure(uncertainSync) && !uncertainSync.manualResolution) {
      throw Object.assign(
        new Error(
          "Há uma tentativa de pedido ERP com resultado desconhecido/timeout. Reenvio bloqueado para evitar duplicidade; confira o UltraFV3 antes de nova tentativa.",
        ),
        {
          status: 409,
          existingErpOrderSyncId: uncertainSync.id,
          pedidoIdImportacao: uncertainSync.pedidoIdImportacao,
          numPedido: uncertainSync.numPedido,
        },
      );
    }

    let supersedesErpOrderSyncId: string | null = null;
    let manualRetryPreflight: Record<string, unknown> | null = null;
    if (uncertainSync?.manualResolution) {
      supersedesErpOrderSyncId = uncertainSync.id;
      const preflightCorrelationId = randomUUID();
      let preflightResponse: unknown = null;
      let preflightClassification: ReturnType<typeof classifyUltraFv3OrderLookup> = { outcome: "unknown", matched: false, erpOrderNumber: null, orderStatus: null };
      try {
        preflightResponse = await requestUltraFv3ReadOnlyWithCredentialsRetry<unknown>(
          `/orderStatus?pedido=${encodeURIComponent(uncertainSync.pedidoIdImportacao)}`,
          sellerCredentials,
          preflightCorrelationId,
        );
        preflightClassification = classifyUltraFv3OrderLookup(preflightResponse, uncertainSync);
      } catch (error) {
        preflightResponse = { lookupFailed: true, message: sanitizeErpOrderErrorMessage(error instanceof Error ? error.message : error) };
      }
      manualRetryPreflight = {
        operation: "manual-resolution-retry-preflight",
        originalErpOrderSyncId: uncertainSync.id,
        originalPedidoIdImportacao: uncertainSync.pedidoIdImportacao,
        outcome: preflightClassification.outcome,
        matched: preflightClassification.matched,
        correlationId: preflightCorrelationId,
        checkedAt: new Date().toISOString(),
        response: sanitizeErpOrderPayload(preflightResponse),
      };
      if (preflightClassification.outcome === "confirmed" || preflightClassification.outcome === "processing") {
        await tx.timelineEvent.create({
          data: {
            type: "status",
            description: `Novo envio ERP cancelado pelo preflight somente leitura: o pedido original apareceu no UltraFV3. pedidoIdImportacao=${uncertainSync.pedidoIdImportacao}; sem novo POST /orders.`,
            opportunityId: opportunity.id,
            ownerSellerId: opportunity.ownerSeller.id,
          },
        });
        return { blockedByPreflight: true as const, pedidoIdImportacao: uncertainSync.pedidoIdImportacao, classification: preflightClassification };
      }
    }

    const numPedido = String(await reserveNextErpOrderNumber(tx));
    const payload = buildOrderPayload(numPedido);
    const sync = await tx.erpOrderSync.create({
      data: {
        tenantId,
        opportunityId: opportunity.id,
        sellerId: opportunity.ownerSeller.id,
        pedidoIdImportacao,
        numPedido,
        status: ErpOrderSyncStatus.pending,
        payloadSent: toJson(payload),
        supersedesErpOrderSyncId,
        ...(manualRetryPreflight ? { erpResponse: toJson(manualRetryPreflight) } : {}),
      },
    });
    await tx.erpOrderStatusHistory.create({
      data: { erpOrderSyncId: sync.id, opportunityId: opportunity.id, syncStatus: ErpOrderSyncStatus.pending, source: "crm-submit" },
    });
    return { blockedByPreflight: false as const, sync, numPedido, payload };
  });

  if (transactionResult.blockedByPreflight) {
    throw Object.assign(new Error("Novo envio cancelado: o preflight encontrou o pedido original no UltraFV3; nenhuma duplicidade foi criada."), {
      status: 409,
      pedidoIdImportacao: transactionResult.pedidoIdImportacao,
      reconciliationOutcome: transactionResult.classification.outcome,
    });
  }
  const { sync, numPedido, payload } = transactionResult;

  logApiEvent("INFO", "[erp order] final validated UltraFV3 /orders payload", {
    ...operationContext,
    correlationId: pedidoIdImportacao,
    payloadValidado: true,
    endpoint: "/orders",
    payload: buildFinalValidatedOrderPayloadLog(payload),
  });

  logApiEvent("INFO", "[ultrafv3/order] order-pending-persisted", {
    ...operationContext,
    pedidoIdImportacao,
    numPedido,
    erpOrderSyncId: sync.id,
  });

  logApiEvent("INFO", "[ultrafv3/order] orders-request-start", {
    endpoint: "/orders",
    correlationId: pedidoIdImportacao,
    NUM_PEDIDO: payload.NUM_PEDIDO,
    PEDIDO_ID_IMPORTACAO: payload.PEDIDO_ID_IMPORTACAO,
    CODVENDEDOR: payload.VENDEDOR,
    OPERADOR: payload.OPERADOR,
    payload: sanitizeUltraValue({ ...payload, PARCEIRO: maskDocument(payload.PARCEIRO) }),
  });

  try {
    logErpOrderRouteStage("[ERP ORDER BEFORE ULTRAFV3 ORDERS]", {
      correlationId,
      opportunityId: opportunity.id,
      userId: opportunity.ownerSeller.id,
      routeStage: "before-ultrafv3-orders",
      startedAt: routeStageStartedAt,
      pedidoIdImportacao,
      erpOrderSyncId: sync.id,
      endpoint: "/orders",
    }, { timeoutMs: ULTRAFV3_ORDER_REQUEST_TIMEOUT_MS });
    logApiEvent("INFO", "[ultrafv3/order] orders-request-start", {
      ...operationContext,
      correlationId: pedidoIdImportacao,
      routeCorrelationId: correlationId,
      erpOrderSyncId: sync.id,
      timeoutMs: ULTRAFV3_ORDER_REQUEST_TIMEOUT_MS,
    });
    const erpResponse = await ultraFv3Client.requestWithCredentials<unknown>("/orders", sellerCredentials, {
      method: "POST",
      body: payload,
      correlationId: pedidoIdImportacao,
      timeoutMs: ULTRAFV3_ORDER_REQUEST_TIMEOUT_MS,
    });
    logApiEvent("INFO", "[ultrafv3/order] orders-response", {
      ...operationContext,
      pedidoIdImportacao,
      numPedido,
      erpOrderSyncId: sync.id,
      result: "received",
    });
    const functionalErrorMessage = getFunctionalOrderErrorMessage(erpResponse);
    if (functionalErrorMessage) {
      throw Object.assign(new Error(`UltraFV3 retornou erro funcional no POST /orders: ${functionalErrorMessage}`), {
        status: 502,
        endpoint: "/orders",
        diagnostics: {
          status: 200,
          endpoint: "/orders",
          method: "POST",
          message: functionalErrorMessage,
          ultraResponse: erpResponse,
          correlationId: pedidoIdImportacao,
          timeoutMs: ULTRAFV3_ORDER_REQUEST_TIMEOUT_MS,
        },
      });
    }
    const erpInternalOrderId = extractErpOrderNumber(erpResponse) || null;
    const erpOrderNumber = getDirectProtocolValue(erpResponse, ["NUM_PEDIDO", "numPedido"]) || numPedido;
    const operationalStatusRaw = extractOperationalStatus(erpResponse, { pedidoIdImportacao, numPedido, erpOrderId: erpInternalOrderId, erpOrderNumber });
    const operationalOrderStatus = normalizeOperationalOrderStatus(operationalStatusRaw);
    const responseOrderStatus = erpResponse && typeof erpResponse === "object" ? normalizeOrderStatus(erpResponse as Record<string, unknown>) : null;
    const updated = await prisma.erpOrderSync.update({
      where: { id: sync.id },
      data: {
        status: ErpOrderSyncStatus.sent,
        erpOrderNumber,
        erpOrderId: erpInternalOrderId,
        operationalStatusRaw,
        operationalOrderStatus,
        ...(responseOrderStatus ? { orderStatus: responseOrderStatus } : {}),
        erpResponse: toJson(erpResponse),
        syncErrors: Prisma.JsonNull,
        sentAt: new Date(),
      },
    });
    await prisma.erpOrderStatusHistory.create({ data: {
      erpOrderSyncId: sync.id, opportunityId: opportunity.id, syncStatus: ErpOrderSyncStatus.sent,
      orderStatus: responseOrderStatus, operationalStatusRaw, source: "ultrafv3-orders-response",
    } });
    logApiEvent("INFO", "[ultrafv3/order] order-sent", {
      ...operationContext,
      pedidoIdImportacao,
      numPedido,
      erpOrderNumber,
      erpInternalOrderId,
      erpOrderSyncId: sync.id,
    });
    logErpOrderRouteStage("[ERP ORDER AFTER ULTRAFV3 ORDERS]", {
      correlationId,
      opportunityId: opportunity.id,
      userId: opportunity.ownerSeller.id,
      routeStage: "after-ultrafv3-orders",
      startedAt: routeStageStartedAt,
      pedidoIdImportacao,
      erpOrderSyncId: sync.id,
      endpoint: "/orders",
    }, { erpOrderNumber });
    return updated;
  } catch (error) {
    const failure = sanitizeUltraOrderFailure(error, { pedidoIdImportacao, numPedido, payload });
    try {
      await prisma.erpOrderSync.update({
        where: { id: sync.id },
        data: {
          status: ErpOrderSyncStatus.error,
          erpResponse: toJson(failure),
          syncErrors: toJson([{ ...failure, at: new Date().toISOString() }]),
        },
      });
      await prisma.erpOrderStatusHistory.create({ data: {
        erpOrderSyncId: sync.id, opportunityId: opportunity.id, syncStatus: ErpOrderSyncStatus.error,
        source: "ultrafv3-orders-error", errorMessage: sanitizeErpOrderErrorMessage(failure.message).slice(0, 500),
      } });
    } catch (persistenceError) {
      logApiEvent("ERROR", "[erp order] failed to persist UltraFV3 submission failure", {
        ...operationContext,
        erpOrderSyncId: sync.id,
        correlationId: pedidoIdImportacao,
        error: persistenceError instanceof Error ? persistenceError.message : String(persistenceError),
      });
    }
    logApiEvent("ERROR", "[erp order] UltraFV3 order submission failed", {
      ...operationContext,
      erpOrderSyncId: sync.id,
      failure,
    });
    throw Object.assign(new Error(failure.message), {
      pedidoIdImportacao,
      status: error instanceof UltraFv3IntegrationError ? error.status ?? (error.code === "timeout" ? 504 : 502) : 502,
      ultraFv3Failure: failure,
      endpoint: failure.endpoint,
      diagnostics: error instanceof UltraFv3IntegrationError ? error.diagnostics : undefined,
      payload: failure.payload,
    });
  }
}

export async function createErpOrderFromOpportunity(
  opportunity: OpportunityForErpOrder,
  rawParams: OrderParameterCodes,
  options: { correlationId?: string } = {},
) {
  const correlationId = options.correlationId || randomUUID();
  const simulateOnly = rawParams.simulateOnly === true;
  if (!simulateOnly) assertErpRuntimeConfigForOrderSubmission();
  logApiEvent("INFO", "[erp order] generation flow started", {
    opportunityId: opportunity.id,
    correlationId,
    simulateOnly,
  });

  try {
    const result = await createErpOrderFromOpportunityUnsafe(opportunity, rawParams, correlationId);
    logApiEvent("INFO", "[erp order] generation flow completed", {
      opportunityId: opportunity.id,
      correlationId,
      simulateOnly,
      erpOrderSyncId: result.id,
      numPedido: result.numPedido,
    });
    return result;
  } catch (error) {
    const source = error && typeof error === "object" ? error as Record<string, unknown> : {};
    const status = error instanceof UltraFv3IntegrationError
      ? error.status ?? (error.code === "timeout" ? 504 : error.code === "unavailable" || error.code === "missing_credentials" ? 503 : 502)
      : typeof source.status === "number" ? source.status : 502;
    const reachabilityFailure = error instanceof UltraFv3IntegrationError
      && ["timeout", "unavailable", "auth_failed"].includes(error.code);
    const message = reachabilityFailure
      ? "UltraFV3 indisponível. Verifique se o servidor, Tailscale e UltraFV3Rest estão conectados antes de tentar novamente."
      : sanitizeErpOrderErrorMessage(error instanceof Error ? error.message : error);
    if (reachabilityFailure) {
      const reason = error.code === "timeout" ? "timeout" : error.code === "auth_failed" ? "auth" : "connect";
      logApiEvent("WARN", "[ERP_REACHABILITY] preflight failed", {
        correlationId,
        class: "ERP_REACHABILITY",
        endpointClass: "ultrafv3_read_only",
        durationMs: SALESMEN_ORDER_SEQUENCE_TIMEOUT_MS,
        reason,
      });
    }
    logApiEvent(status >= 500 ? "ERROR" : "WARN", "[erp order] generation flow failed", {
      opportunityId: opportunity.id,
      correlationId,
      simulateOnly,
      status,
      error: message,
    });
    if (error instanceof Error) {
      Object.assign(error, { status, correlationId, message });
      throw error;
    }
    throw Object.assign(new Error(message || "Falha ao gerar pedido ERP."), { status, correlationId });
  }
}

const PROTOCOL_TEST_MARKER = "protocol_test";
const ORDER_IDENTIFIER_FIELD_PATTERN = /PEDIDO|ORDER|NUMERO|NUM|SEQUENCIA|SEQUENCE|DOCUMENTO|CODIGO|COD|ID/i;
const SAFE_RESPONSE_HEADER_PATTERN = /^(content-type|content-length|date|server|x-request-id|x-correlation-id)$/i;

export type ErpOrderProtocolIdentifierHit = {
  path: string;
  field: string;
  type: string;
  value: string;
};

const collectOrderIdentifierHits = (value: unknown, path = "$", output: ErpOrderProtocolIdentifierHit[] = [], depth = 0) => {
  if (depth > 8 || value === null || value === undefined) return output;
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectOrderIdentifierHits(item, `${path}[${index}]`, output, depth + 1));
    return output;
  }
  if (typeof value !== "object") return output;
  for (const [field, nested] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = `${path}.${field}`;
    if (ORDER_IDENTIFIER_FIELD_PATTERN.test(field) && ["string", "number", "bigint", "boolean"].includes(typeof nested)) {
      output.push({
        path: nextPath,
        field,
        type: typeof nested,
        value: String(nested),
      });
    }
    if (nested && typeof nested === "object") collectOrderIdentifierHits(nested, nextPath, output, depth + 1);
  }
  return output;
};

export const collectUltraFv3OrderIdentifierHits = (payload: unknown) => collectOrderIdentifierHits(payload);

export type ErpOrderReconciliationOutcome = "confirmed" | "processing" | "rejected" | "unknown";

const RECONCILIATION_IMPORT_ID_KEYS = ["PEDIDO_ID_IMPORTACAO", "pedidoIdImportacao", "importId", "idImportacao"];
const RECONCILIATION_ORDER_NUMBER_KEYS = ["NUM_PEDIDO", "numPedido", "PEDIDO_NUMERO", "numeroPedido", "orderNumber"];

const collectReconciliationRecords = (payload: unknown) => {
  const records: Record<string, unknown>[] = [];
  const visit = (value: unknown, depth = 0) => {
    if (depth > 6 || value === null || value === undefined) return;
    if (Array.isArray(value)) {
      value.forEach((item) => visit(item, depth + 1));
      return;
    }
    if (typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    records.push(record);
    Object.values(record).forEach((nested) => {
      if (nested && typeof nested === "object") visit(nested, depth + 1);
    });
  };
  visit(payload);
  return records;
};

const RECONCILIATION_ERP_ORDER_ID_KEYS = ["PEDIDO_ID", "pedidoId", "ID_PEDIDO", "idPedido"];

export type ErpOrderRecordExpected = { pedidoIdImportacao: string; numPedido?: string | null; erpOrderId?: string | null; erpOrderNumber?: string | null };

const isExpectedOrderRecord = (record: Record<string, unknown>, expected: ErpOrderRecordExpected) => {
  const importId = pickFirstString(record, RECONCILIATION_IMPORT_ID_KEYS);
  const numPedido = pickFirstString(record, RECONCILIATION_ORDER_NUMBER_KEYS);
  const erpOrderId = pickFirstString(record, RECONCILIATION_ERP_ORDER_ID_KEYS);
  return importId === expected.pedidoIdImportacao
    || Boolean(expected.erpOrderId && erpOrderId === expected.erpOrderId)
    || Boolean((expected.erpOrderNumber || expected.numPedido) && numPedido === (expected.erpOrderNumber || expected.numPedido));
};

const hasOrderIdentifier = (record: Record<string, unknown>) =>
  Boolean(pickFirstString(record, [...RECONCILIATION_IMPORT_ID_KEYS, ...RECONCILIATION_ORDER_NUMBER_KEYS, ...RECONCILIATION_ERP_ORDER_ID_KEYS]));

/**
 * Registro do pedido numa resposta do UltraFV3. O `/orderStatus` ignora o filtro `?pedido=` e devolve
 * todos os pedidos: vale só o registro identificado (`PEDIDO_ID_IMPORTACAO`, `PEDIDO_ID` ou número),
 * nunca o primeiro. `identified` diz se a resposta traz algum identificador; sem nenhum, quem chama
 * decide se mantém a leitura antiga.
 */
export function findErpOrderRecord(payload: unknown, expected: ErpOrderRecordExpected) {
  const records = collectReconciliationRecords(payload);
  return {
    record: records.find((record) => isExpectedOrderRecord(record, expected)) ?? null,
    identified: records.some(hasOrderIdentifier),
  };
}

export function extractMatchedOperationalStatus(
  payload: unknown,
  expected: ErpOrderRecordExpected,
): string | null {
  const matching = findErpOrderRecord(payload, expected).record;
  if (!matching) return null;
  const value = pickFirstString(matching, ["SITUACAO_PEDIDO", "situacaoPedido", "situacao", "SITUACAO", "status", "STATUS"]);
  return value ? value.toUpperCase().slice(0, 80) : null;
}

/** Classifies only an exact, identifier-bound UltraFV3 result. Empty/unmatched results are never proof of non-creation. */
export function classifyUltraFv3OrderLookup(
  payload: unknown,
  expected: ErpOrderRecordExpected,
): { outcome: ErpOrderReconciliationOutcome; matched: boolean; erpOrderNumber: string | null; orderStatus: ErpOrderFulfillmentStatus | null } {
  const matching = findErpOrderRecord(payload, expected).record;
  if (!matching) return { outcome: "unknown", matched: false, erpOrderNumber: null, orderStatus: null };

  const statusText = pickFirstString(matching, ["status", "STATUS", "situacao", "SITUACAO", "resultado", "RESULTADO"]).toLowerCase();
  const orderStatus = normalizeOrderStatus(matching);
  const erpOrderNumber = getDirectProtocolValue(matching, ["NUM_PEDIDO", "numPedido"]) || expected.numPedido || null;
  if (/(rejeit|recus|cancelad|invalid|erro|error|failed|falha)/i.test(statusText)) {
    return { outcome: "rejected", matched: true, erpOrderNumber, orderStatus };
  }
  if (/(process|aguard|fila|pend|analise|análise)/i.test(statusText)) {
    return { outcome: "processing", matched: true, erpOrderNumber, orderStatus: orderStatus ?? ErpOrderFulfillmentStatus.pendente };
  }
  return { outcome: "confirmed", matched: true, erpOrderNumber, orderStatus: orderStatus ?? ErpOrderFulfillmentStatus.pendente };
}

const sanitizeProtocolHeaders = (headers: Record<string, string>) =>
  Object.fromEntries(Object.entries(headers)
    .filter(([key]) => SAFE_RESPONSE_HEADER_PATTERN.test(key))
    .map(([key, value]) => [key, sanitizeErpOrderPayload(value)]));

const getDirectProtocolValue = (payload: unknown, keys: string[]): string | null => {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (value !== undefined && value !== null && String(value).trim()) return String(value).trim();
  }
  for (const nestedKey of ["data", "response", "result", "retorno", "Retorno", "order", "pedido"]) {
    const found: string | null = getDirectProtocolValue(record[nestedKey], keys);
    if (found) return found;
  }
  return null;
};

const buildProtocolTestOrderPayload = async (
  opportunity: OpportunityForErpOrder,
  rawParams: OrderParameterCodes,
  pedidoIdImportacao: string,
) => {
  const params = normalizeErpOrderParameterCodes(rawParams);
  const parameterDiagnostics = getErpOrderParameterDiagnostics(rawParams);
  const missingParameter = Object.entries(params).find(
    ([key, value]) => !["simulateOnly", "erpOrderObservation"].includes(key) && !value,
  );
  if (missingParameter)
    throw Object.assign(new Error(`Payload inválido: código ERP ausente em ${missingParameter[0]}.`), {
      status: 422,
      parameterDiagnostics,
    });
  if (opportunity.stage !== "ganho")
    throw Object.assign(new Error("Operação inválida: apenas oportunidades na etapa Ganha podem gerar pedido ERP."), { status: 400 });

  const clientPayload = opportunity.client as Record<string, unknown>;
  const rawClientPayload = clientPayload.rawPayload && typeof clientPayload.rawPayload === "object"
    ? (clientPayload.rawPayload as Record<string, unknown>)
    : {};
  const clientErpCode = pickFirstString(clientPayload, ["code", "erpCode", "externalCode", "erpClientCode"])
    || pickFirstString(rawClientPayload, ["PARCEIRO", "CODPARCEIRO", "CODCLIENTE", "code", "erpCode", "codigo", "CODIGO", "partnerCode"]);
  const numericClientErpCode = toUltraNumber(clientErpCode);
  if (!clientErpCode) throw Object.assign(new Error("Cliente sem código ERP para gerar pedido."), { status: 400 });

  const sellerErpCode = opportunity.ownerSeller.erpCode?.trim();
  const operatorCode = opportunity.ownerSeller.erpOperatorCode?.trim();
  if (!sellerErpCode) throw Object.assign(new Error("Vendedor sem vínculo ERP: informe o CODVENDEDOR no cadastro do usuário."), { status: 400 });
  if (!operatorCode) throw Object.assign(new Error("Vendedor sem operador ERP configurado no CRM."), { status: 400 });
  if (!opportunity.ownerSeller.erpLoginUsername?.trim() || !opportunity.ownerSeller.erpLoginPasswordEncrypted)
    throw Object.assign(new Error("Vendedor sem Login FV3/Senha FV3."), { status: 400 });
  if (!opportunity.items.length) throw Object.assign(new Error("Operação inválida: oportunidade sem itens para envio ao ERP."), { status: 400 });
  if (opportunity.items.some((item) => !item.erpProductCode?.trim())) throw Object.assign(new Error("Payload inválido: há item sem código ERP."), { status: 400 });
  const itemWithoutProductClass = opportunity.items.find((item) => !resolveOrderItemProductClassCode(item));
  if (itemWithoutProductClass) throw Object.assign(new Error("Payload inválido: há item sem classificação ERP."), { status: 400 });
  if (opportunity.items.some((item) => !item.unit?.trim())) throw Object.assign(new Error("Payload inválido: há item sem unidade de medida."), { status: 400 });
  if (opportunity.items.some((item) => Number(item.unitPrice) <= 0 || Number(item.netTotal) <= 0))
    throw Object.assign(new Error("Payload inválido: pedido ERP bloqueado por item com preço zerado."), { status: 400 });
  await assertReferenceCode("priceTables", params.priceTableCode, "Tabela preço inválida para emissão ERP.");
  await assertReferenceCode("operations", params.operationCode, "Operação inválida para emissão ERP.");
  await assertReferenceCode("receivingConditions", params.receivingConditionCode, "Condição de recebimento inválida para emissão ERP.");
  await assertReferenceCode("paymentMethods", params.paymentMethodCode, "Forma de pagamento inválida para emissão ERP.");

  const now = new Date();
  const expectedDeliveryDate = parseIsoDateOnlyAsUtc(params.expectedDeliveryDate);
  if (!expectedDeliveryDate) throw Object.assign(new Error("Payload inválido: Data prevista de entrega obrigatória no formato YYYY-MM-DD."), { status: 400, parameterDiagnostics });
  await assertOpportunityItemsMatchErp(opportunity, params.priceTableCode);
  const numericSellerErpCode = Number(sellerErpCode);
  const numericOperatorCode = Number(operatorCode);
  if (!Number.isFinite(numericSellerErpCode) || !Number.isFinite(numericOperatorCode))
    throw Object.assign(new Error("Vínculo ERP inválido para vendedor."), { status: 400 });

  const itens = opportunity.items.map((item, index) => {
    const unitFields = resolveOrderItemUnitFields(item);
    return {
      PEDIDO_ID: null,
      ITEM: index + 1,
      CODPRODUTO: toUltraNumber(item.erpProductCode),
      CODPRODUTO_CLAS: toUltraNumber(resolveOrderItemProductClassCode(item)),
      QTD_PEDIDO: Number(item.quantity),
      PRECO: Number(item.unitPrice),
      PRECO_LISTA: Number(item.unitPrice),
      VALOR_BRUTO: roundMoney(Number(item.grossTotal || 0)),
      VALOR_ACRESCIMO: 0,
      VALOR_DESCONTO: roundMoney(Number(item.discountTotal || 0)),
      VALOR_LIQUIDO: roundMoney(Number(item.netTotal || 0)),
      DESCRICAO_UNMED: unitFields.DESCRICAO_UNMED,
      UND_MEDIDA: unitFields.UND_MEDIDA,
      QTD_UNMED: 1,
      PESO_EMBALAGEM: 0,
      PESO_PRODUTO: null,
      MOTIVO_CANCELAMENTO: "",
      OBS: "",
      VALOR_ICMS_DESON: 0,
      ICMS_DESON_DESCTO_FINANCEIRO: "N",
    };
  });
  const valorBruto = roundMoney(opportunity.items.reduce((sum, item) => sum + Number(item.grossTotal || 0), 0));
  const valorDesconto = roundMoney(opportunity.items.reduce((sum, item) => sum + Number(item.discountTotal || 0), 0));
  const valorLiquido = roundMoney(opportunity.items.reduce((sum, item) => sum + Number(item.netTotal || 0), 0));
  const qtdPedido = roundMoney(opportunity.items.reduce((sum, item) => sum + Number(item.quantity || 0), 0));
  const validationPayload: UltraFv3OrderPayload = {
    PEDIDO_ID: null,
    PARCEIRO: numericClientErpCode,
    NUM_PEDIDO: "1",
    DATA_PEDIDO: formatDateDot(now),
    DATA_PREV_ENTREGA: formatDateDot(expectedDeliveryDate),
    VENDEDOR: numericSellerErpCode,
    OPERADOR: numericOperatorCode,
    CODOPER: toUltraNumber(params.operationCode),
    CODFILIAL: toUltraNumber(params.branchCode),
    TABELA_PRECO: toUltraNumber(params.priceTableCode),
    CODCONDREC: toUltraNumber(params.receivingConditionCode),
    FORMA: toUltraNumber(params.paymentMethodCode),
    VALOR_BRUTO: valorBruto,
    VALOR_ACRESCIMO: 0,
    VALOR_DESCONTO: valorDesconto,
    VALOR_LIQUIDO: valorLiquido,
    QTD_PEDIDO: qtdPedido,
    PRIORIDADE: 9,
    TIPO_MOVIMENTO: "PEDIDO",
    PEDIDO_ID_IMPORTACAO: pedidoIdImportacao,
    DATA_CANCELAMENTO: "",
    OBS_PEDIDO: params.erpOrderObservation,
    OBSERVACAO_INTERNA: null,
    ITENS: itens,
  };
  const payloadValidationErrors = validateUltraFv3OrderPayload(validationPayload);
  if (payloadValidationErrors.length) throw Object.assign(new Error("Payload UltraFV3 /orders inválido; teste bloqueado antes de chamar o ERP."), { status: 422, errors: payloadValidationErrors });
  return { ...validationPayload, NUM_PEDIDO: "0" } satisfies UltraFv3OrderPayload;
};

export async function runUltraFv3OrderProtocolTest(
  opportunity: OpportunityForErpOrder,
  rawParams: OrderParameterCodes,
  options: { correlationId?: string } = {},
) {
  if (!opportunity.client.tenantId) throw Object.assign(new Error("Tenant do cliente não comprovado; teste de protocolo bloqueado."), { status: 409 });
  assertErpRuntimeConfigForOrderSubmission();
  const correlationId = options.correlationId || randomUUID();
  const pedidoIdImportacao = randomUUID();
  const existingAttempts = await prisma.erpOrderSync.findMany({
    where: {
      opportunityId: opportunity.id,
      OR: [
        { status: ErpOrderSyncStatus.sent },
        { status: ErpOrderSyncStatus.pending },
        { status: ErpOrderSyncStatus.error },
        { erpResponse: { path: ["protocolTest"], equals: true } },
        { syncErrors: { path: ["0", "operation"], equals: PROTOCOL_TEST_MARKER } },
      ],
    },
    orderBy: [{ createdAt: "desc" }],
  });
  const existing = existingAttempts.find((attempt) =>
    attempt.status === ErpOrderSyncStatus.sent ||
    attempt.status === ErpOrderSyncStatus.pending ||
    isUncertainErpOrderFailure(attempt) ||
    (attempt.erpResponse && typeof attempt.erpResponse === "object" && !Array.isArray(attempt.erpResponse) && (attempt.erpResponse as Record<string, unknown>).protocolTest === true) ||
    (Array.isArray(attempt.syncErrors) && attempt.syncErrors.some((entry) => entry && typeof entry === "object" && (entry as Record<string, unknown>).operation === PROTOCOL_TEST_MARKER))
  );
  if (existing) throw Object.assign(new Error("Teste de protocolo bloqueado: oportunidade já possui pedido/tentativa/protocol_test."), { status: 409, existingErpOrderSyncId: existing.id });

  const payload = await buildProtocolTestOrderPayload(opportunity, rawParams, pedidoIdImportacao);
  const sellerCredentials = {
    username: opportunity.ownerSeller.erpLoginUsername!.trim(),
    password: decryptErpCredential(opportunity.ownerSeller.erpLoginPasswordEncrypted!),
  };
  await ultraFv3Client.authenticateWithCredentials(sellerCredentials);
  const sync = await prisma.erpOrderSync.create({
    data: {
      tenantId: opportunity.client.tenantId,
      opportunityId: opportunity.id,
      sellerId: opportunity.ownerSeller.id,
      pedidoIdImportacao,
      numPedido: "0",
      status: ErpOrderSyncStatus.pending,
      payloadSent: toJson(payload),
      syncErrors: toJson([{ operation: PROTOCOL_TEST_MARKER, at: new Date().toISOString(), correlationId }]),
    },
  });

  logApiEvent("WARN", "[ultrafv3/order protocol test] executing controlled POST /orders", {
    opportunityId: opportunity.id,
    erpOrderSyncId: sync.id,
    pedidoIdImportacao,
    submittedNumPedido: "0",
    payload: sanitizeErpOrderPayload(payload),
  });

  try {
    const orderResult = await ultraFv3Client.requestWithCredentialsRaw<unknown>("/orders", sellerCredentials, {
      method: "POST",
      body: payload,
      correlationId: pedidoIdImportacao,
      timeoutMs: ULTRAFV3_ORDER_REQUEST_TIMEOUT_MS,
    });
    const orderResponseIdentifierHits = collectUltraFv3OrderIdentifierHits(orderResult.body);
    const erpInternalOrderId = getDirectProtocolValue(orderResult.body, ["PEDIDO_ID", "ID_PEDIDO", "pedidoId", "idPedido"]);
    const returnedNumPedido = getDirectProtocolValue(orderResult.body, ["NUM_PEDIDO", "NUMPEDIDO", "NUMERO_PEDIDO"]);
    const statusQueries = [
      { mode: "pedidoIdImportacao", value: pedidoIdImportacao },
      ...(erpInternalOrderId ? [{ mode: "erpInternalOrderId", value: erpInternalOrderId }] : []),
      ...(returnedNumPedido && returnedNumPedido !== "0" ? [{ mode: "returnedNumPedido", value: returnedNumPedido }] : []),
    ];
    const statusResults: Record<string, unknown> = {};
    const statusHits: ErpOrderProtocolIdentifierHit[] = [];
    for (const query of statusQueries) {
      try {
        const statusResponse = await ultraFv3Client.requestWithCredentialsRaw<unknown>(
          `/orderStatus?pedido=${encodeURIComponent(query.value)}`,
          sellerCredentials,
          { correlationId: `${pedidoIdImportacao}-${query.mode}`, timeoutMs: ULTRAFV3_REQUEST_TIMEOUT_MS },
        );
        const safeBody = sanitizeErpOrderPayload(statusResponse.body);
        statusResults[query.mode] = {
          query: query.value,
          httpStatus: statusResponse.status,
          headers: sanitizeProtocolHeaders(statusResponse.headers),
          response: safeBody,
          identifierHits: collectUltraFv3OrderIdentifierHits(statusResponse.body),
        };
        statusHits.push(...collectUltraFv3OrderIdentifierHits(statusResponse.body).map((hit) => ({ ...hit, path: `${query.mode}:${hit.path}` })));
      } catch (error) {
        statusResults[query.mode] = {
          query: query.value,
          error: sanitizeErpOrderErrorMessage(error instanceof Error ? error.message : String(error)),
        };
      }
    }

    const report = {
      protocolTest: true,
      testExecuted: true,
      pedidoIdImportacao,
      submittedNumPedido: "0",
      ordersHttpStatus: orderResult.status,
      ordersAccepted: true,
      ordersHeaders: sanitizeProtocolHeaders(orderResult.headers),
      orderResponse: sanitizeErpOrderPayload(orderResult.body),
      erpInternalOrderId,
      returnedNumPedido,
      displayOrderNumberCandidate: null,
      orderResponseIdentifierHits,
      orderStatusByImportId: statusResults.pedidoIdImportacao ?? null,
      orderStatusByErpInternalOrderId: statusResults.erpInternalOrderId ?? null,
      orderStatusByReturnedNumPedido: statusResults.returnedNumPedido ?? null,
      orderStatusIdentifierHits: statusHits,
      manualVerificationRequired: true,
      warnings: ["Confira no UltraFV3 qual número sequencial foi exibido para este pedido."],
    };
    await prisma.erpOrderSync.update({
      where: { id: sync.id },
      data: {
        status: ErpOrderSyncStatus.sent,
        erpOrderNumber: null,
        erpResponse: toJson(report),
        syncErrors: Prisma.JsonNull,
        sentAt: new Date(),
      },
    });
    return report;
  } catch (error) {
    const failure = {
      protocolTest: true,
      testExecuted: true,
      pedidoIdImportacao,
      submittedNumPedido: "0",
      ordersAccepted: false,
      uncertain: isUltraFv3TimeoutError(error),
      message: sanitizeErpOrderErrorMessage(error instanceof Error ? error.message : String(error)),
      manualVerificationRequired: true,
      warnings: ["Resultado incerto: não repita automaticamente. Confira manualmente no UltraFV3 usando o PEDIDO_ID_IMPORTACAO."],
    };
    await prisma.erpOrderSync.update({
      where: { id: sync.id },
      data: {
        status: ErpOrderSyncStatus.error,
        erpResponse: toJson(failure),
        syncErrors: toJson([{ operation: PROTOCOL_TEST_MARKER, at: new Date().toISOString(), correlationId, ...failure }]),
      },
    });
    throw Object.assign(new Error(failure.message), { status: failure.uncertain ? 504 : 502, protocolTestReport: failure, pedidoIdImportacao });
  }
}

type ErpOrderStatusLookupExpected = { pedidoIdImportacao: string; numPedido: string | null; erpOrderId: string | null; erpOrderNumber: string | null };
type ErpOrderStatusSyncAttempt = Pick<
  Prisma.ErpOrderSyncGetPayload<{}>,
  "id" | "opportunityId" | "status" | "erpResponse" | "pedidoIdImportacao" | "erpOrderId" | "erpOrderNumber" | "numPedido" | "orderStatus" | "operationalStatusRaw" | "sentAt"
>;

/**
 * Tentativa `error` com recusa definitiva no POST /orders não volta à conferência. A de resultado
 * incerto (timeout/rede, mesma regra do bloqueio de reenvio) é conferida só pela chave de importação.
 * A resposta original do POST fica em `erpResponse`, que a conferência não sobrescreve.
 */
export function planErpOrderStatusLookup(order: Pick<ErpOrderStatusSyncAttempt, "status" | "erpResponse" | "pedidoIdImportacao" | "erpOrderId" | "erpOrderNumber" | "numPedido">):
  | { skip: true; reason: "definitive_rejection" }
  | { skip: false; queries: string[]; expected: ErpOrderStatusLookupExpected } {
  if (order.status === ErpOrderSyncStatus.error) {
    if (!isUncertainErpOrderFailure({ status: order.status, syncErrors: null, erpResponse: order.erpResponse })) {
      return { skip: true, reason: "definitive_rejection" };
    }
    return {
      skip: false,
      queries: [order.pedidoIdImportacao],
      expected: { pedidoIdImportacao: order.pedidoIdImportacao, numPedido: null, erpOrderId: null, erpOrderNumber: null },
    };
  }
  return {
    skip: false,
    queries: Array.from(new Set([order.pedidoIdImportacao, order.erpOrderId, order.erpOrderNumber, order.numPedido].filter((value): value is string => Boolean(value)))),
    expected: { pedidoIdImportacao: order.pedidoIdImportacao, numPedido: order.numPedido, erpOrderId: order.erpOrderId, erpOrderNumber: order.erpOrderNumber },
  };
}

/** Sem registro do ERP casado (outcome unknown) grava só a conferência: nunca situação, histórico ou timeline. */
export function buildErpOrderStatusReconciliation(
  order: ErpOrderStatusSyncAttempt,
  lookup: {
    response: unknown;
    classification: ReturnType<typeof classifyUltraFv3OrderLookup>;
    expected: ErpOrderStatusLookupExpected;
    queries: string[];
    correlationId: string;
    reconciledAt: Date;
  },
) {
  const { response, classification, expected, queries, correlationId, reconciledAt } = lookup;
  const reconciliationAudit = { operation: "orderStatus-reconciliation", outcome: classification.outcome, matched: classification.matched, queryOrder: queries, correlationId, at: reconciledAt.toISOString(), response: sanitizeErpOrderPayload(response) };
  if (!classification.matched || classification.outcome === "unknown") {
    return {
      located: false as const,
      data: {
        lastStatusPayload: toJson(reconciliationAudit),
        syncErrors: toJson([{ ...reconciliationAudit, nonCritical: true, message: "Resultado inconclusivo; reenvio permanece bloqueado." }]),
        statusSyncedAt: reconciledAt,
      } satisfies Prisma.ErpOrderSyncUpdateManyMutationInput,
      history: null,
      timelineDescription: null,
    };
  }
  const confirmed = classification.outcome === "confirmed";
  const operationalStatusRaw = extractMatchedOperationalStatus(response, expected);
  const nextSyncStatus = confirmed ? ErpOrderSyncStatus.sent : classification.outcome === "processing" ? ErpOrderSyncStatus.pending : order.status;
  const nextOrderStatus = classification.orderStatus ?? order.orderStatus;
  const nextOperationalStatusRaw = operationalStatusRaw ?? order.operationalStatusRaw;
  const changed = nextSyncStatus !== order.status || nextOrderStatus !== order.orderStatus || nextOperationalStatusRaw !== order.operationalStatusRaw;
  return {
    located: true as const,
    data: {
      ...(confirmed ? { status: ErpOrderSyncStatus.sent, erpOrderNumber: classification.erpOrderNumber || order.erpOrderNumber || order.numPedido, sentAt: order.sentAt || reconciledAt } : {}),
      ...(classification.outcome === "processing" ? { status: ErpOrderSyncStatus.pending } : {}),
      ...(classification.orderStatus ? { orderStatus: classification.orderStatus } : {}),
      ...(operationalStatusRaw ? { operationalStatusRaw, operationalOrderStatus: normalizeOperationalOrderStatus(operationalStatusRaw) } : {}),
      lastStatusPayload: toJson(reconciliationAudit),
      // A recusa confirmada fica em syncErrors (lido pelo bloqueio de reenvio, como antes) e não
      // sobrescreve a resposta original do POST em erpResponse.
      syncErrors: classification.outcome === "rejected"
        ? toJson([{ ...reconciliationAudit, nonCritical: true, message: "UltraFV3 confirmou a recusa pela chave de importação." }])
        : Prisma.JsonNull,
      statusSyncedAt: reconciledAt,
    } satisfies Prisma.ErpOrderSyncUpdateManyMutationInput,
    history: changed
      ? { erpOrderSyncId: order.id, opportunityId: order.opportunityId, syncStatus: nextSyncStatus, orderStatus: nextOrderStatus, operationalStatusRaw: nextOperationalStatusRaw, source: "ultrafv3-order-status" }
      : null,
    timelineDescription: changed && operationalStatusRaw ? `Pedido ERP ${order.numPedido || order.id}: situação atualizada para ${operationalStatusRaw}.` : null,
  };
}

export async function syncErpOrderStatuses(opportunityId?: string, erpOrderSyncId?: string) {
  const orders = await prisma.erpOrderSync.findMany({
    where: {
      status: { in: [ErpOrderSyncStatus.sent, ErpOrderSyncStatus.pending, ErpOrderSyncStatus.error] },
      ...(opportunityId ? { opportunityId } : {}),
      ...(erpOrderSyncId ? { id: erpOrderSyncId } : {}),
    },
    include: { seller: { select: { erpLoginUsername: true, erpLoginPasswordEncrypted: true } }, opportunity: { select: { clientId: true } }, manualResolution: true },
    orderBy: [{ createdAt: "desc" }],
  });

  let syncedCount = 0;
  let notFoundCount = 0;
  let callFailedCount = 0;
  let skippedDefinitiveCount = 0;
  for (const order of orders) {
    if (order.manualResolution) continue;
    const plan = planErpOrderStatusLookup(order);
    if (plan.skip) {
      skippedDefinitiveCount += 1;
      continue;
    }
    const syncStartedAt = new Date();
    const correlationId = randomUUID();
    let query = order.pedidoIdImportacao;
    try {
      const encryptedPassword = order.seller.erpLoginPasswordEncrypted?.trim();
      const username = order.seller.erpLoginUsername?.trim();
      const credentials = username && encryptedPassword
        ? { username, password: decryptErpCredential(encryptedPassword) }
        : null;
      const { queries, expected } = plan;
      let response: unknown = null;
      let classification: ReturnType<typeof classifyUltraFv3OrderLookup> = { outcome: "unknown", matched: false, erpOrderNumber: null, orderStatus: null };
      query = queries[0] || order.pedidoIdImportacao;
      for (const candidate of queries) {
        query = candidate;
        let candidateResponse: unknown;
        try {
          candidateResponse = credentials
            ? await requestUltraFv3ReadOnlyWithCredentialsRetry<unknown>(`/orderStatus?pedido=${encodeURIComponent(candidate)}`, credentials, correlationId)
            : await requestUltraFv3ReadOnlyWithRetry<unknown>(`/orderStatus?pedido=${encodeURIComponent(candidate)}`, correlationId);
        } catch (sellerCredentialError) {
          if (!credentials || !ultraFv3Client.hasGlobalCredentials()) throw sellerCredentialError;
          candidateResponse = await requestUltraFv3ReadOnlyWithRetry<unknown>(`/orderStatus?pedido=${encodeURIComponent(candidate)}`, correlationId);
        }
        response = candidateResponse;
        classification = classifyUltraFv3OrderLookup(candidateResponse, expected);
        if (classification.matched) break;
      }
      logApiEvent("INFO", "[erp order status] querying UltraFV3 orderStatus", {
        erpOrderSyncId: order.id,
        opportunityId: order.opportunityId,
        pedidoIdImportacao: order.pedidoIdImportacao,
        query,
        correlationId,
      });
      const reconciledAt = new Date();
      const reconciliation = buildErpOrderStatusReconciliation(order, { response, classification, expected, queries, correlationId, reconciledAt });
      const persisted = await prisma.erpOrderSync.updateMany({
        where: { id: order.id, OR: [{ statusSyncedAt: null }, { statusSyncedAt: { lte: syncStartedAt } }] },
        data: reconciliation.data,
      });
      if (persisted.count === 0) continue; // a synchronization started later already consolidated the state
      if (reconciliation.history) await prisma.erpOrderStatusHistory.create({ data: reconciliation.history });
      if (reconciliation.timelineDescription) await prisma.timelineEvent.create({ data: {
        type: "status", opportunityId: order.opportunityId, clientId: order.opportunity.clientId,
        ownerSellerId: order.sellerId, description: reconciliation.timelineDescription,
      } });
      if (reconciliation.located) syncedCount += 1;
      else notFoundCount += 1;
      logApiEvent("INFO", "[erp order status] UltraFV3 order status synced", {
        erpOrderSyncId: order.id,
        opportunityId: order.opportunityId,
        pedidoIdImportacao: order.pedidoIdImportacao,
        query,
        outcome: classification.outcome,
        orderStatus: classification.orderStatus,
      });
    } catch (error) {
      callFailedCount += 1;
      const message = error instanceof Error ? error.message : String(error);
      await prisma.erpOrderSync.update({
        where: { id: order.id },
        data: {
          syncErrors: toJson([
            { message, at: new Date().toISOString(), operation: "orderStatus", correlationId, nonCritical: true },
          ]),
          statusSyncedAt: new Date(),
        },
      });
      logApiEvent(
        "WARN",
        "[erp order status] UltraFV3 order status sync failed (non-critical)",
        {
          erpOrderSyncId: order.id,
          opportunityId: order.opportunityId,
          pedidoIdImportacao: order.pedidoIdImportacao,
          query,
          correlationId,
          error: message,
          nonCritical: true,
        },
      );
      await sleep(250);
    }
  }

  const errorCount = notFoundCount + callFailedCount;
  return {
    syncedCount,
    errorCount,
    diagnostics: {
      nonCriticalOrderStatusErrors: errorCount,
      orderStatusNotFound: notFoundCount,
      orderStatusCallFailures: callFailedCount,
      orderStatusSkippedDefinitiveErrors: skippedDefinitiveCount,
    },
  };
}


export async function getZeroNumPedidoDryRunReport() {
  const rows = await prisma.erpOrderSync.findMany({
    where: { OR: [{ numPedido: "0" }, { erpOrderNumber: "0" }] },
    orderBy: [{ createdAt: "desc" }],
    take: 100,
    select: {
      opportunityId: true,
      pedidoIdImportacao: true,
      status: true,
      createdAt: true,
      numPedido: true,
      erpOrderNumber: true,
      opportunity: { select: { clientId: true } },
    },
  });
  return {
    count: rows.length,
    requiresManualUltraFv3Review: rows.length > 0,
    records: rows.map((row) => ({
      opportunityId: row.opportunityId,
      clientId: row.opportunity.clientId,
      data: row.createdAt.toISOString(),
      pedidoIdImportacao: row.pedidoIdImportacao,
      status: row.status,
      numPedido: row.numPedido,
      erpOrderNumber: row.erpOrderNumber,
      action: "necessita conferência manual no UltraFV3",
    })),
  };
}

export { getErpOrderOperationalSummary } from "./erpOrderOperationalSummary.js";
