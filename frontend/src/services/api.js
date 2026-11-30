import { supabase } from "./supabase";
import {
  ESCRITORIOS_ARQUITETURA,
  ID_MONTEZUMA,
} from "../constants/escritorios";
import { escritorioIdsClientesOrdemServico } from "../pages/ordens-servico/ordensServicoUtils";
import { STATUS as TAREFA_STATUS } from "../pages/tarefas/tarefasHelpers";
import {
  arredondarMoeda,
  diluirDescontoNosItens,
  enriquecerNumerosPedidos,
  fatorDescontoPedido,
  marcarDescontoDiluido,
  normalizarNomeMaterial,
  normalizarMateriaisLista,
  resumoValoresPedido,
  statusPedidoAutomaticoDasOrdens,
  validarItemPedido,
} from "../utils/pedidosUtils";
import {
  calcularValoresDetalhadosProjecao,
  calcularValoresPorTipo,
  normalizarItensProjecao,
} from "../utils/projecaoUtils";
import { semanasDoMes } from "../pages/relatorios-diretoria/relatoriosDiretoriaUtils";
import { inserirEtapaMurosSeFaltar } from "../utils/etapasObra";
import {
  calcularTotalValoresProposta,
  calcularTotalValoresPropostaYbyoca,
  normalizarPropostaDados,
  normalizarPropostaDadosYbyoca,
} from "../utils/orcamentoPropostaUtils";

function projecaoPayloadComValoresDerivados(payload) {
  const itens = normalizarItensProjecao(
    payload?.itens != null ? payload.itens : [],
  );
  const valores = calcularValoresPorTipo(itens);
  return { itens, ...valores };
}

function projecaoValoresDetalhadosPayload(dados) {
  if (
    dados?.valor_investimento === undefined &&
    dados?.valor_financiado === undefined
  ) {
    return {};
  }
  const detalhados = calcularValoresDetalhadosProjecao({
    valor_investimento: dados.valor_investimento,
    valor_financiado: dados.valor_financiado,
  });
  return {
    valor_investimento: detalhados.valor_investimento,
    valor_financiado: detalhados.valor_financiado,
  };
}

function normalizeCnpjNif(val) {
  if (val === undefined || val === null) return null;
  const digits = String(val).replace(/\D/g, "");
  return digits.length ? digits : null;
}

function omitUndefined(obj) {
  if (!obj || typeof obj !== "object") return {};
  const out = { ...obj };
  Object.keys(out).forEach((k) => {
    if (out[k] === undefined) delete out[k];
  });
  return out;
}

const STATUS_AP_AGUARDANDO = "Aguardando pagamento";
const STATUS_AP_PAGO = "Pago";
const MATERIAIS_SELECT_COM_AP =
  "*, fornecedores(nome), contas_pagar_fornecedor(id, status_pagamento, data_pagamento)";

function isStatusApPago(status) {
  return String(status || "").trim().toLowerCase() === "pago";
}

function contaPagarDeMaterial(material) {
  const raw = material?.contas_pagar_fornecedor;
  if (!raw) return null;
  return Array.isArray(raw) ? raw[0] || null : raw;
}

function anexarStatusPagamentoFornecedor(materiais) {
  return (materiais || []).map((m) => {
    if (!m || typeof m !== "object") return m;
    const conta = contaPagarDeMaterial(m);
    return {
      ...m,
      status_pagamento_fornecedor: conta?.status_pagamento || null,
      conta_pagar_id: conta?.id ?? null,
    };
  });
}

function mapContaPagarParaItemFinanceiro(row) {
  if (!row) return null;
  return {
    id: row.id,
    conta_pagar_id: row.id,
    material_id: row.material_id,
    material: row.descricao,
    valor: row.valor,
    status_pagamento: row.status_pagamento,
    status_financeiro: row.status_pagamento,
    data_vencimento: row.data_vencimento,
    data_pagamento: row.data_pagamento,
    obra_id: row.obra_id,
    fornecedor_id: row.fornecedor_id,
    fornecedores: row.fornecedores || null,
    obras: row.obras || null,
  };
}

function mapContaPagarPrestadorParaItemFinanceiro(row) {
  if (!row) return null;
  return {
    id: row.id,
    conta_pagar_id: row.id,
    mao_de_obra_id: row.mao_de_obra_id,
    descricao: row.descricao,
    valor: row.valor,
    status_pagamento: row.status_pagamento,
    status_financeiro: row.status_pagamento,
    data_pagamento: row.data_pagamento,
    obra_id: row.obra_id,
    prestador_id: row.prestador_id,
    prestadores: row.prestadores || null,
    obras: row.obras || null,
  };  
}

async function upsertExtratoFromMaterial(material) {
  if (!material?.id || material.obra_id == null) return null;
  const valor = parseFloat(material.valor);
  const valorNum = Number.isFinite(valor) ? valor : 0;

  const { data: extratoData, error: errFind } = await supabase
    .from("relatorio_extrato")
    .select("id")
    .eq("material_id", material.id)
    .maybeSingle();
  if (errFind) throw errFind;

  if (extratoData?.id) {
    const { data, error } = await supabase
      .from("relatorio_extrato")
      .update({
        valor: valorNum,
        descricao: material.material,
      })
      .eq("id", extratoData.id)
      .select("*")
      .single();
    if (error) throw error;
    return data;
  }

  if (!(valorNum > 0)) return null;

  const { data, error } = await supabase
    .from("relatorio_extrato")
    .insert([
      {
        obra_id: material.obra_id,
        material_id: material.id,
        descricao: material.material,
        tipo: "Material",
        quantidade: material.quantidade,
        data: material.data_solicitacao || new Date().toISOString(),
        valor: valorNum,
        validacao: 0,
        status_financeiro: STATUS_AP_AGUARDANDO,
        etapa_nome: material.etapa_nome || null,
      },
    ])
    .select("*")
    .single();
  if (error) throw error;
  return data;
}

async function upsertContaPagarFromMaterial(material) {
  if (!material?.id || !material.fornecedor_id || material.obra_id == null) {
    return null;
  }
  const espelho = {
    obra_id: material.obra_id,
    fornecedor_id: material.fornecedor_id,
    descricao: String(material.material || "").trim() || "Material",
    valor: parseFloat(material.valor) || 0,
    data_vencimento: material.data_vencimento ?? null,
    updated_at: new Date().toISOString(),
  };

  const { data: existing, error: errFind } = await supabase
    .from("contas_pagar_fornecedor")
    .select("id")
    .eq("material_id", material.id)
    .maybeSingle();
  if (errFind) throw errFind;

  if (existing?.id) {
    const { data, error } = await supabase
      .from("contas_pagar_fornecedor")
      .update(espelho)
      .eq("id", existing.id)
      .select("*")
      .single();
    if (error) throw error;
    return data;
  }

  const { data, error } = await supabase
    .from("contas_pagar_fornecedor")
    .insert({
      material_id: material.id,
      ...espelho,
      status_pagamento: STATUS_AP_AGUARDANDO,
    })
    .select("*")
    .single();
  if (error) throw error;
  return data;
}

async function upsertContaPagarFromMaoDeObra(maoDeObra) {
  if (!maoDeObra?.id || !maoDeObra.prestador_id || maoDeObra.obra_id == null) {
    return null;
  }
  const espelho = {
    obra_id: maoDeObra.obra_id,
    prestador_id: maoDeObra.prestador_id,
    descricao: [maoDeObra.tipo, maoDeObra.profissional].filter(Boolean).join(" - ") || "Mão de obra",
    valor: parseFloat(maoDeObra.valor_orcado) || 0,
    updated_at: new Date().toISOString()
  };

  const { data: existing, error: errFind } = await supabase
    .from("contas_pagar_prestador")
    .select("id")
    .eq("mao_de_obra_id", maoDeObra.id)
    .maybeSingle();
  if (errFind) throw errFind;

  if (existing?.id) {
    const { data, error } = await supabase
      .from("contas_pagar_prestador")
      .update(espelho)
      .eq("id", existing.id)
      .select("*")
      .single();
    if (error) throw error;
    return data;
  }

  const { data, error } = await supabase
    .from("contas_pagar_prestador")
    .insert({
      mao_de_obra_id: maoDeObra.id,
      ...espelho,
      status_pagamento: STATUS_AP_AGUARDANDO,
    })
    .select("*")
    .single();
  if (error) throw error;
  return data;
}

async function removeContaPagarIfAguardando(materialId) {
  if (materialId == null) return;
  const { data: existing, error: errFind } = await supabase
    .from("contas_pagar_fornecedor")
    .select("id, status_pagamento")
    .eq("material_id", materialId)
    .maybeSingle();
  if (errFind) throw errFind;
  if (!existing) return;

  if (isStatusApPago(existing.status_pagamento)) {
    const e = new Error(
      "Não é possível remover o fornecedor: a conta a pagar já está marcada como paga.",
    );
    e.code = "AP_PAGA";
    throw e;
  }

  const { error } = await supabase
    .from("contas_pagar_fornecedor")
    .delete()
    .eq("id", existing.id);
  if (error) throw error;
}

function formatHoraPtBr(iso) {
  try {
    return new Date(iso).toLocaleTimeString("pt-BR", {
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function formatReservaSalaConflitoMessage(conflito) {
  const label = conflito?.cliente_nome || conflito?.titulo || "outra reunião";
  const de = formatHoraPtBr(conflito?.inicio);
  const ate = formatHoraPtBr(conflito?.fim);
  if (de && ate) {
    return `Sala ocupada das ${de} às ${ate} por ${label}.`;
  }
  return `Sala ocupada neste horário por ${label}.`;
}

function isReservaSalaOverlapError(error) {
  const msg = String(error?.message || error?.details || "");
  const code = String(error?.code || "");
  return (
    code === "23P01" ||
    /overlap|no_overlap|exclusion|reservas_sala_no_overlap/i.test(msg)
  );
}

const CODE_SALA_OCUPADA_AO_MOVER = "SALA_OCUPADA_AO_MOVER";
const RESERVA_SALA_SELECT =
  "id, titulo, cliente_nome, inicio, fim, observacoes";

export function isReservaSalaConflitoAoMoverError(err) {
  return Boolean(err && err.code === CODE_SALA_OCUPADA_AO_MOVER);
}

function criarErroSalaOcupadaAoMover(conflito) {
  const err = new Error(
    conflito
      ? formatReservaSalaConflitoMessage(conflito)
      : "A sala já está reservada neste horário.",
  );
  err.code = CODE_SALA_OCUPADA_AO_MOVER;
  err.conflito = conflito || null;
  return err;
}

async function buscarConflitoReservaSala({ inicio, fim, excludeId } = {}) {
  if (!inicio || !fim) return null;

  let query = supabase
    .from("reservas_sala")
    .select("id, titulo, cliente_nome, inicio, fim")
    .lt("inicio", fim)
    .gt("fim", inicio)
    .limit(1);

  if (excludeId) query = query.neq("id", excludeId);

  const { data, error } = await query;
  if (error) throw error;
  return Array.isArray(data) && data.length > 0 ? data[0] : null;
}

async function resolverReservaSalaDoCompromisso(compromisso) {
  if (!compromisso) return null;

  if (compromisso.reserva_sala_id) {
    const { data, error } = await supabase
      .from("reservas_sala")
      .select(RESERVA_SALA_SELECT)
      .eq("id", compromisso.reserva_sala_id)
      .maybeSingle();
    if (error) throw error;
    return data || null;
  }

  if (!compromisso.titulo || !compromisso.data_hora) return null;

  const { data, error } = await supabase
    .from("reservas_sala")
    .select(RESERVA_SALA_SELECT)
    .eq("titulo", String(compromisso.titulo).trim())
    .eq("inicio", compromisso.data_hora)
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

function aplicarDeltaIso(iso, deltaMs) {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return null;
  return new Date(t + deltaMs).toISOString();
}

async function atualizarHorarioReservaSala(id, { inicio, fim }) {
  const { data, error } = await supabase
    .from("reservas_sala")
    .update({ inicio, fim, updated_at: new Date().toISOString() })
    .eq("id", id)
    .select(RESERVA_SALA_SELECT)
    .single();

  if (error) {
    if (isReservaSalaOverlapError(error)) {
      const conflito = await buscarConflitoReservaSala({
        inicio,
        fim,
        excludeId: id,
      });
      throw criarErroSalaOcupadaAoMover(conflito);
    }
    throw error;
  }
  return data;
}

async function buscarCompromissosParaRemoverReserva(filtro) {
  const selectCom = "id, titulo, data_hora, reserva_sala_id, status";
  const selectSem = "id, titulo, data_hora, status";
  let query = supabase.from("agenda").select(selectCom);
  for (const [key, value] of Object.entries(filtro || {})) {
    if (key === "gte_data_hora") {
      query = query.gte("data_hora", value);
    } else {
      query = query.eq(key, value);
    }
  }
  let { data, error } = await query;
  if (error && /reserva_sala_id/i.test(String(error.message || error.details || ""))) {
    let retry = supabase.from("agenda").select(selectSem);
    for (const [key, value] of Object.entries(filtro || {})) {
      if (key === "gte_data_hora") {
        retry = retry.gte("data_hora", value);
      } else {
        retry = retry.eq(key, value);
      }
    }
    ({ data, error } = await retry);
  }
  if (error) throw error;
  return Array.isArray(data) ? data : data ? [data] : [];
}

async function removerReservasSalaDosCompromissos(compromissos) {
  const lista = Array.isArray(compromissos)
    ? compromissos.filter(Boolean)
    : compromissos
      ? [compromissos]
      : [];
  if (!lista.length) return;

  const idsDiretos = [
    ...new Set(
      lista
        .map((c) => c.reserva_sala_id)
        .filter(Boolean)
        .map(String),
    ),
  ];

  const semVinculo = lista.filter(
    (c) => !c.reserva_sala_id && c.titulo && c.data_hora,
  );
  const idsHeuristica = [];

  for (const c of semVinculo) {
    const { data, error } = await supabase
      .from("reservas_sala")
      .select("id")
      .eq("titulo", String(c.titulo).trim())
      .eq("inicio", c.data_hora)
      .limit(1);
    if (error) throw error;
    if (data?.[0]?.id) idsHeuristica.push(String(data[0].id));
  }

  const ids = [...new Set([...idsDiretos, ...idsHeuristica])];
  if (!ids.length) return;

  const { error } = await supabase.from("reservas_sala").delete().in("id", ids);
  if (error) throw error;
}

async function enrichOrdensServicoComUsuarios(rows) {
  const lista = Array.isArray(rows) ? rows : rows ? [rows] : [];
  if (lista.length === 0) return rows;

  const ids = new Set();
  for (const row of lista) {
    if (row.criador_id) ids.add(row.criador_id);
    if (row.responsavel_id) ids.add(row.responsavel_id);
    if (row.concluido_por_id) ids.add(row.concluido_por_id);
  }
  if (ids.size === 0) return rows;

  const { data: usuarios, error } = await supabase
    .from("usuarios")
    .select("id, nome, assinatura_url")
    .in("id", [...ids]);
  if (error) throw error;

  const porId = Object.fromEntries(
    (usuarios || []).map((u) => [
      String(u.id),
      { id: u.id, nome: u.nome, assinatura_url: u.assinatura_url || null },
    ]),
  );
  const enriquecer = (row) => ({
    ...row,
    criador: row.criador_id ? porId[String(row.criador_id)] || null : null,
    responsavel: row.responsavel_id
      ? porId[String(row.responsavel_id)] || null
      : null,
    concluido_por: row.concluido_por_id
      ? porId[String(row.concluido_por_id)] || null
      : null,
  });

  return Array.isArray(rows) ? lista.map(enriquecer) : enriquecer(lista[0]);
}

function normalizarOutrosJsonb(val) {
  if (Array.isArray(val)) {
    return val.map((s) => String(s ?? "").trim()).filter(Boolean);
  }
  if (typeof val === "string" && val.trim()) {
    return [val.trim()];
  }
  return [];
}

function isExtratoFinanceiroPago(statusFinanceiro) {
  return (statusFinanceiro || "").toLowerCase().trim() === "pago";
}

/** MdO conta como pago quando todos os lançamentos de extrato ligados estão "Pago". */
function mdoPagoNoExtrato(extratos) {
  const lista = Array.isArray(extratos)
    ? extratos
    : extratos
      ? [extratos]
      : [];
  if (!lista.length) return false;
  return lista.every((e) => isExtratoFinanceiroPago(e?.status_financeiro));
}

async function mapaExtratosPorMaoDeObraId(maoDeObraIds) {
  const ids = [...new Set((maoDeObraIds || []).filter((id) => id != null))];
  const mapa = new Map();
  if (!ids.length) return mapa;

  const { data, error } = await supabase
    .from("relatorio_extrato")
    .select("mao_de_obra_id, status_financeiro, valor")
    .in("mao_de_obra_id", ids);
  if (error) throw error;

  (data || []).forEach((extrato) => {
    const chave = String(extrato.mao_de_obra_id);
    if (!mapa.has(chave)) mapa.set(chave, []);
    mapa.get(chave).push(extrato);
  });
  return mapa;
}

function calcularStatusLotePorExtratos(extratos) {
  if (!extratos?.length) return "pendente";
  const pagos = extratos.filter((e) =>
    isExtratoFinanceiroPago(e.status_financeiro),
  ).length;
  if (pagos === 0) return "pendente";
  if (pagos === extratos.length) return "pago";
  return "parcial";
}

function normalizeObraIdForHistorico(obraId) {
  if (obraId == null || obraId === "") return null;
  if (typeof obraId === "number" && Number.isFinite(obraId)) return obraId;
  const s = String(obraId).trim();
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  return s;
}

const PEDIDO_SELECT_ITENS =
  "obra_pedido_itens(id, material, quantidade, unidade, data_entrega, created_at, fornecedor_id, data_pagamento, valor, valor_unitario)";

const PEDIDO_SELECT_BASE = `id, obra_id, numero, status, status_manual, solicitante_id, solicitante_nome, created_at, updated_at, desconto_valor, desconto_percentual, desconto_modo, ${PEDIDO_SELECT_ITENS}`;

const PEDIDO_SELECT_SIMPLES =
  "id, obra_id, numero, status, solicitante_id, solicitante_nome, created_at, updated_at";

const OBRA_PEDIDO_CLIENTE_SELECT =
  "nome, telefone, email, cpf, rua, numero_casa, bairro, cidade, estado, cep, complemento, rua_obra, numero_obra, bairro_obra";

async function proximoNumeroPedidoObra(obraId) {
  const oid = normalizeObraIdForHistorico(obraId);
  if (oid == null) return 1;
  const { data, error } = await supabase
    .from("obra_pedidos")
    .select("numero")
    .eq("obra_id", oid)
    .order("numero", { ascending: false })
    .limit(1);
  if (error) {
    if (/numero|column/i.test(error.message || "")) return null;
    throw error;
  }
  return (data?.[0]?.numero ?? 0) + 1;
}

function itemPedidoComMaterialMaiusculo(item) {
  if (!item || item.material == null) return item;
  return { ...item, material: normalizarNomeMaterial(item.material) };
}

function normalizarPedido(row) {
  if (!row) return row;
  const itensRaw = row.itens ?? row.obra_pedido_itens ?? [];
  const itens = (Array.isArray(itensRaw) ? itensRaw : []).map(
    itemPedidoComMaterialMaiusculo,
  );
  const { obra_pedido_itens: _omit, ...rest } = row;
  return {
    ...rest,
    itens,
  };
}

function mensagemErroPedido(error) {
  const msg = error?.message || "";
  const code = error?.code || "";
  if (code === "23502" && /material|quantidade|data_entrega/i.test(msg)) {
    return "A tabela obra_pedidos ainda tem colunas antigas (material/quantidade). Execute supabase/migrations/20260515140000_obra_pedidos_fix.sql no SQL Editor.";
  }
  if (
    code === "42P01" ||
    /obra_pedido_itens/i.test(msg) ||
    /relationship/i.test(msg) ||
    /schema cache/i.test(msg)
  ) {
    return "Estrutura de pedidos incompleta no Supabase. Execute as migrações em supabase/migrations/ (incluindo 20260515140000_obra_pedidos_fix.sql).";
  }
  return msg || "Não foi possível concluir a operação de pedidos.";
}

function statusGrupoCompraEhComprado(status) {
  return String(status || "").trim().toLowerCase() === "comprado";
}

function erroPorColunaAusente(error, coluna) {
  const msg = String(error?.message || "");
  const code = String(error?.code || "");
  if (code === "42703") return true;
  return new RegExp(coluna, "i").test(msg) && /column|schema cache/i.test(msg);
}

function itemPedidoEstaNoRelatorio(item) {
  return item?.material_relatorio_id != null;
}

function dataYmdOuNull(valor) {
  if (valor == null || valor === "") return null;
  const s = String(valor).split("T")[0].trim();
  return s || null;
}

/** Vencimento no financeiro: data de pagamento do item; se vazia, a de entrega. */
function dataVencimentoDoItemPedido(item) {
  return dataYmdOuNull(item?.data_pagamento) || dataYmdOuNull(item?.data_entrega);
}

async function atualizarCamposPedido(pedidoId, campos) {
  let { error } = await supabase
    .from("obra_pedidos")
    .update(campos)
    .eq("id", pedidoId);
  if (error && campos.status_manual !== undefined && erroPorColunaAusente(error, "status_manual")) {
    const semFlag = { ...campos };
    delete semFlag.status_manual;
    ({ error } = await supabase
      .from("obra_pedidos")
      .update(semFlag)
      .eq("id", pedidoId));
  }
  if (error) throw new Error(mensagemErroPedido(error));
}

async function tocarPedidoAtualizado(pedidoId) {
  const { error } = await supabase
    .from("obra_pedidos")
    .update({ updated_at: new Date().toISOString() })
    .eq("id", pedidoId);
  if (error) throw new Error(mensagemErroPedido(error));
}

async function sincronizarStatusPedidoComOrdens(pedidoId) {
  if (pedidoId == null) return;

  let { data: pedido, error: errP } = await supabase
    .from("obra_pedidos")
    .select("id, status, status_manual")
    .eq("id", pedidoId)
    .maybeSingle();
  if (errP && erroPorColunaAusente(errP, "status_manual")) {
    const fb = await supabase
      .from("obra_pedidos")
      .select("id, status")
      .eq("id", pedidoId)
      .maybeSingle();
    if (fb.error) throw new Error(mensagemErroPedido(fb.error));
    pedido = fb.data ? { ...fb.data, status_manual: false } : null;
  } else if (errP) {
    throw new Error(mensagemErroPedido(errP));
  }
  if (!pedido || pedido.status_manual) return;

  const { data: grupos, error: errG } = await supabase
    .from("obra_pedido_grupos_compra")
    .select("status")
    .eq("pedido_id", pedidoId);
  if (errG) throw new Error(mensagemErroPedido(errG));

  const automatico = statusPedidoAutomaticoDasOrdens(
    (grupos || []).map((g) => g.status),
  );
  if (!automatico || automatico === pedido.status) return;

  await atualizarCamposPedido(pedidoId, {
    status: automatico,
    updated_at: new Date().toISOString(),
  });
}

async function anexarItensAosPedidos(pedidos) {
  if (!pedidos?.length) return pedidos;
  const ids = pedidos.map((p) => p.id).filter((id) => id != null);
  if (!ids.length) return pedidos;

  const { data: itens, error } = await supabase
    .from("obra_pedido_itens")
    .select(
      "id, pedido_id, material, quantidade, unidade, data_entrega, created_at, grupo_compra_id, material_relatorio_id, fornecedor_id, data_pagamento, valor, valor_unitario, etapa_nome",
    )
    .in("pedido_id", ids);
  if (error) throw new Error(mensagemErroPedido(error));

  const porPedido = {};
  for (const item of itens || []) {
    const pid = item.pedido_id;
    if (!porPedido[pid]) porPedido[pid] = [];
    porPedido[pid].push(itemPedidoComMaterialMaiusculo(item));
  }
  return pedidos.map((p) => ({ ...p, itens: porPedido[p.id] || [] }));
}

async function enriquecerPedidosComObra(pedidos) {
  if (!pedidos?.length) return pedidos;
  const obraIds = [
    ...new Set(pedidos.map((p) => p.obra_id).filter((id) => id != null)),
  ];
  if (!obraIds.length) return pedidos;

  const { data: obras, error } = await supabase
    .from("obras")
    .select(
      `id, local, cliente, cliente_id, etapas_selecionadas, clientes!cliente_id(${OBRA_PEDIDO_CLIENTE_SELECT})`,
    )
    .in("id", obraIds);
  if (error) {
    console.warn("[pedidos] enriquecer obras:", error);
    return pedidos;
  }

  const mapa = Object.fromEntries((obras || []).map((o) => [String(o.id), o]));
  return pedidos.map((p) => ({
    ...p,
    obras: mapa[String(p.obra_id)] ?? null,
  }));
}

async function buscarPedidosComItens(buildQuery) {
  let { data, error } = await buildQuery(PEDIDO_SELECT_BASE);
  if (error) {
    const fallback = await buildQuery(PEDIDO_SELECT_SIMPLES);
    if (fallback.error) throw new Error(mensagemErroPedido(fallback.error));
    const base = enriquecerNumerosPedidos(
      (fallback.data || []).map(normalizarPedido),
    );
    return enriquecerNumerosPedidos(await anexarItensAosPedidos(base));
  }
  return enriquecerNumerosPedidos((data || []).map(normalizarPedido));
}

function sanitizeClientePayload(dados) {
  if (!dados || typeof dados !== "object") return {};
  const rest = { ...dados };
  delete rest.classe_id;
  delete rest.prestador_id;
  delete rest.escritorio_id;
  delete rest.id;
  delete rest.created_at;
  return omitUndefined(rest);
}

const STATUS_TAREFA_VALIDOS = new Set([
  "Pendente",
  "Aguardando Validação",
  "Concluída",
]);

function normalizarStatusTarefa(raw) {
  const s = String(raw || "").trim();
  if (s === "Em Andamento") return "Pendente";
  if (STATUS_TAREFA_VALIDOS.has(s)) return s;
  return "Pendente";
}

export const api = {
  getFinanceiro: async (tabela, escritorioId, mes, ano) => {
    if (!escritorioId) return [];

    const primeiroDia = `${ano}-${String(mes).padStart(2, "0")}-01`;
    const ultimoDia = new Date(ano, parseInt(String(mes), 10), 0).getDate();
    const dataFim = `${ano}-${String(mes).padStart(2, "0")}-${String(ultimoDia).padStart(2, "0")}`;

    let query = supabase
      .from(tabela)
      .select("*")
      .eq("escritorio_id", escritorioId);

    const { data, error } = await query
      .gte("data", primeiroDia)
      .lte("data", dataFim)
      .order("data", { ascending: true });

    if (error) throw error;
    return data;
  },

  getFinanceiroTodos: async (
    tabela,
    escritorioId,
    { apenasValidados = false } = {},
  ) => {
    if (!escritorioId) return [];
    let query = supabase
      .from(tabela)
      .select("*")
      .eq("escritorio_id", escritorioId)
      .order("data", { ascending: false });
    if (apenasValidados) {
      query = query.eq("validacao", 1);
    }
    const { data, error } = await query;
    if (error) throw error;
    return data || [];
  },

  /**
   * Caixa geral: operação validada ± empréstimos em aberto.
   * @returns {{ entradas: number, saidas: number, emprestado: number, tomado: number, saldo: number }}
   */
  getFinanceiroCaixaSaldo: async (escritorioId) => {
    const vazio = {
      entradas: 0,
      saidas: 0,
      emprestado: 0,
      tomado: 0,
      saldo: 0,
    };
    if (!escritorioId) return vazio;

    const { data, error } = await supabase.rpc("saldo_caixa_escritorio", {
      p_escritorio_id: escritorioId,
    });
    if (error) throw error;
    const row = Array.isArray(data) ? data[0] : data;
    return {
      entradas: parseFloat(row?.entradas) || 0,
      saidas: parseFloat(row?.saidas) || 0,
      emprestado: parseFloat(row?.emprestado) || 0,
      tomado: parseFloat(row?.tomado) || 0,
      saldo: parseFloat(row?.saldo) || 0,
    };
  },

  createFinanceiro: async (tabela, dadosBase) => {
    if (!dadosBase?.escritorio_id) {
      throw new Error("escritorio_id obrigatório em createFinanceiro");
    }
    let registros = [];
    const isParcelado = dadosBase.formaPagamento === "Parcelado";
    const isRecorrente =
      Boolean(dadosBase.recorrente) &&
      !isParcelado &&
      Number(dadosBase.recorrencias) > 1;
    const grupoId = isParcelado
      ? `grp_${Date.now()}`
      : isRecorrente
        ? `rec_${Date.now()}`
        : null;

    const prepararDado = (valor, dataParcela, index, total, descricao) => {
      const payload = {
        descricao: descricao ?? dadosBase.descricao,
        forma: isParcelado
          ? `Parcelado (${index}/${total})`
          : dadosBase.formaPagamento,
        valor: valor,
        data: dataParcela,
        escritorio_id: dadosBase.escritorio_id,
        grupo_id: grupoId,
        validacao: 0,
      };

      Object.keys(payload).forEach((key) => {
        if (payload[key] === undefined) delete payload[key];
      });

      return payload;
    };

    if (isParcelado) {
      const parcelas = parseInt(dadosBase.parcelas.replace("X", ""), 10);
      const valorParcela = parseFloat(dadosBase.valor) / parcelas;
      for (let i = 1; i <= parcelas; i++) {
        let d = new Date(dadosBase.data + "T12:00:00");
        d.setMonth(d.getMonth() + (i - 1));
        registros.push(
          prepararDado(
            valorParcela,
            d.toISOString().split("T")[0],
            i,
            parcelas,
          ),
        );
      }
    } else if (isRecorrente) {
      const total = parseInt(dadosBase.recorrencias, 10);
      const valor = parseFloat(dadosBase.valor);
      const descBase = String(dadosBase.descricao || "").trim();
      for (let i = 1; i <= total; i++) {
        let d = new Date(dadosBase.data + "T12:00:00");
        d.setMonth(d.getMonth() + (i - 1));
        registros.push(
          prepararDado(
            valor,
            d.toISOString().split("T")[0],
            i,
            total,
            `${descBase} (${i}/${total})`,
          ),
        );
      }
    } else {
      registros.push(prepararDado(parseFloat(dadosBase.valor), dadosBase.data));
    }

    const { data, error } = await supabase
      .from(tabela)
      .insert(registros)
      .select();
    if (error) throw error;
    return data;
  },

  /**
   * Adiciona N ocorrências mensais ao final de um grupo recorrente e renumerar índices.
   */
  estenderRecorrenciaFinanceiro: async (
    tabela,
    itemId,
    quantidade,
    escritorioId,
  ) => {
    if (!escritorioId) {
      throw new Error("escritorio_id obrigatório em estenderRecorrenciaFinanceiro");
    }
    const qtd = parseInt(quantidade, 10);
    if (!qtd || qtd < 1) {
      throw new Error("quantidade inválida");
    }

    const { data: item, error: errItem } = await supabase
      .from(tabela)
      .select("*")
      .eq("id", itemId)
      .eq("escritorio_id", escritorioId)
      .single();
    if (errItem) throw errItem;
    if (!item?.grupo_id || !String(item.grupo_id).startsWith("rec_")) {
      throw new Error("Lançamento não pertence a um grupo recorrente");
    }

    const { data: grupo, error: errGrupo } = await supabase
      .from(tabela)
      .select("id, data, descricao, valor, forma")
      .eq("grupo_id", item.grupo_id)
      .eq("escritorio_id", escritorioId)
      .order("data", { ascending: true });
    if (errGrupo) throw errGrupo;
    if (!grupo?.length) throw new Error("Grupo recorrente vazio");

    const strip = (d) =>
      String(d || "")
        .replace(/\s*\(\d+\s*\/\s*\d+\)\s*$/i, "")
        .trim();
    const descBase = strip(item.descricao) || strip(grupo[0].descricao);
    const ultimo = grupo[grupo.length - 1];
    const totalNovo = grupo.length + qtd;
    const novos = [];

    for (let i = 1; i <= qtd; i++) {
      const d = new Date(ultimo.data + "T12:00:00");
      d.setMonth(d.getMonth() + i);
      novos.push({
        descricao: `${descBase} (${grupo.length + i}/${totalNovo})`,
        forma: item.forma,
        valor: parseFloat(item.valor),
        data: d.toISOString().split("T")[0],
        escritorio_id: escritorioId,
        grupo_id: item.grupo_id,
        validacao: 0,
      });
    }

    for (let i = 0; i < grupo.length; i++) {
      const { error: errUp } = await supabase
        .from(tabela)
        .update({ descricao: `${descBase} (${i + 1}/${totalNovo})` })
        .eq("id", grupo[i].id)
        .eq("escritorio_id", escritorioId);
      if (errUp) throw errUp;
    }

    const { data, error } = await supabase.from(tabela).insert(novos).select();
    if (error) throw error;
    return data;
  },

  updateFinanceiro: async (tabela, id, dados, escritorioId) => {
    if (!escritorioId) {
      throw new Error("escritorio_id obrigatório em updateFinanceiro");
    }

    const {
      alterar_todas_parcelas,
      alterar_futuros,
      alterar_grupo_todo,
      diferenca_proxima_parcela,
      ratear_diferenca_todas,
      ...dadosLimpos
    } = dados;

    if (dadosLimpos.formaPagamento) {
      dadosLimpos.forma = dadosLimpos.formaPagamento;
      delete dadosLimpos.formaPagamento;
    }
    delete dadosLimpos.classe_id;
    delete dadosLimpos.prestador_id;
    delete dadosLimpos.parcelas;
    delete dadosLimpos.recorrente;
    delete dadosLimpos.recorrencias;
    delete dadosLimpos.escritorio_id;

    Object.keys(dadosLimpos).forEach((k) => {
      if (dadosLimpos[k] === undefined) delete dadosLimpos[k];
    });

    const precisaGrupo =
      alterar_todas_parcelas ||
      alterar_futuros ||
      alterar_grupo_todo ||
      diferenca_proxima_parcela !== undefined ||
      ratear_diferenca_todas !== undefined;

    if (precisaGrupo) {
      const { data: itemAtual } = await supabase
        .from(tabela)
        .select("grupo_id, data, descricao")
        .eq("id", id)
        .eq("escritorio_id", escritorioId)
        .single();

      if (itemAtual?.grupo_id) {
        if (diferenca_proxima_parcela !== undefined) {
          const { data: proximaParcela } = await supabase
            .from(tabela)
            .select("id, valor")
            .eq("grupo_id", itemAtual.grupo_id)
            .eq("escritorio_id", escritorioId)
            .gt("data", itemAtual.data)
            .order("data", { ascending: true })
            .limit(1)
            .maybeSingle();

          if (proximaParcela) {
            const novoValorProxima =
              parseFloat(proximaParcela.valor) +
              parseFloat(diferenca_proxima_parcela);
            await supabase
              .from(tabela)
              .update({ valor: novoValorProxima })
              .eq("id", proximaParcela.id)
              .eq("escritorio_id", escritorioId);
          }
        } else if (ratear_diferenca_todas !== undefined) {
          const { data: parcelasRestantes } = await supabase
            .from(tabela)
            .select("id, valor")
            .eq("grupo_id", itemAtual.grupo_id)
            .eq("escritorio_id", escritorioId)
            .gt("data", itemAtual.data);

          if (parcelasRestantes && parcelasRestantes.length > 0) {
            const diffPorParcela =
              parseFloat(ratear_diferenca_todas) / parcelasRestantes.length;
            for (const parcela of parcelasRestantes) {
              const novoValorParcela =
                parseFloat(parcela.valor) + diffPorParcela;
              await supabase
                .from(tabela)
                .update({ valor: novoValorParcela })
                .eq("id", parcela.id)
                .eq("escritorio_id", escritorioId);
            }
          }
        } else if (
          alterar_grupo_todo ||
          alterar_futuros ||
          alterar_todas_parcelas
        ) {
          const isRec = String(itemAtual.grupo_id).startsWith("rec_");
          const soFuturos = Boolean(alterar_futuros || alterar_todas_parcelas);
          const patch = {};
          if (dadosLimpos.valor !== undefined) patch.valor = dadosLimpos.valor;
          if (dadosLimpos.forma !== undefined) patch.forma = dadosLimpos.forma;

          if (Object.keys(patch).length > 0) {
            let q = supabase
              .from(tabela)
              .update(patch)
              .eq("grupo_id", itemAtual.grupo_id)
              .eq("escritorio_id", escritorioId)
              .neq("id", id);
            if (soFuturos) q = q.gt("data", itemAtual.data);
            await q;
          }

          if (dadosLimpos.descricao !== undefined && isRec) {
            const strip = (d) =>
              String(d || "")
                .replace(/\s*\(\d+\s*\/\s*\d+\)\s*$/i, "")
                .trim();
            const descBase = strip(dadosLimpos.descricao);
            const { data: todos } = await supabase
              .from(tabela)
              .select("id, data")
              .eq("grupo_id", itemAtual.grupo_id)
              .eq("escritorio_id", escritorioId)
              .order("data", { ascending: true });
            const total = todos?.length || 1;
            for (let i = 0; i < (todos || []).length; i++) {
              const membro = todos[i];
              if (soFuturos && membro.data < itemAtual.data) continue;
              await supabase
                .from(tabela)
                .update({ descricao: `${descBase} (${i + 1}/${total})` })
                .eq("id", membro.id)
                .eq("escritorio_id", escritorioId);
            }
            const idxAtual = (todos || []).findIndex((t) => t.id === id);
            dadosLimpos.descricao = `${descBase} (${Math.max(idxAtual, 0) + 1}/${total})`;
          }
        }
      }
    }

    const { data, error } = await supabase
      .from(tabela)
      .update(dadosLimpos)
      .eq("id", id)
      .eq("escritorio_id", escritorioId)
      .select();
    if (error) throw error;
    return data[0];
  },

  deleteFinanceiro: async (tabela, id, excluirTodas = false, escritorioId) => {
    if (!escritorioId) {
      throw new Error("escritorio_id obrigatório em deleteFinanceiro");
    }
    if (excluirTodas) {
      const { data: item } = await supabase
        .from(tabela)
        .select("grupo_id")
        .eq("id", id)
        .eq("escritorio_id", escritorioId)
        .single();
      if (item?.grupo_id) {
        const { error } = await supabase
          .from(tabela)
          .delete()
          .eq("grupo_id", item.grupo_id)
          .eq("escritorio_id", escritorioId);
        if (error) throw error;
        return;
      }
    }

    const { error } = await supabase
      .from(tabela)
      .delete()
      .eq("id", id)
      .eq("escritorio_id", escritorioId);
    if (error) throw error;
  },

  getOrcamentos: async (escritorioId) => {
    if (!escritorioId) return [];
    const { data, error } = await supabase
      .from("orcamentos")
      .select("*")
      .eq("escritorio_id", escritorioId)
      .order("data", { ascending: false });
    if (error) throw error;
    return data;
  },

  getOrcamentoById: async (id, escritorioId) => {
    if (!id || !escritorioId) return null;
    const { data, error } = await supabase
      .from("orcamentos")
      .select("*")
      .eq("id", id)
      .eq("escritorio_id", escritorioId)
      .maybeSingle();
    if (error) throw error;
    return data;
  },

  ensureNumeroPropostaOrcamento: async (id, escritorioId) => {
    if (!id || !escritorioId) {
      throw new Error("id e escritorio_id obrigatórios");
    }
    const atual = await api.getOrcamentoById(id, escritorioId);
    if (!atual) throw new Error("Orçamento não encontrado.");
    if (atual.numero_proposta) return atual;

    const ref = atual.data || atual.created_at || new Date().toISOString();
    const ano = new Date(ref).getFullYear();
    const inicioAno = `${ano}-01-01T00:00:00.000Z`;
    const fimAno = `${ano}-12-31T23:59:59.999Z`;

    const { data: ultimo, error: errUltimo } = await supabase
      .from("orcamentos")
      .select("numero_proposta")
      .eq("escritorio_id", escritorioId)
      .gte("data", inicioAno)
      .lte("data", fimAno)
      .not("numero_proposta", "is", null)
      .order("numero_proposta", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (errUltimo) throw errUltimo;

    const proximo = (ultimo?.numero_proposta || 0) + 1;
    return api.updateOrcamento(id, { numero_proposta: proximo }, escritorioId);
  },

  updatePropostaOrcamento: async (id, propostaDados, escritorioId) => {
    if (!id || !escritorioId) {
      throw new Error(
        "id e escritorio_id obrigatórios em updatePropostaOrcamento",
      );
    }
    const norm = normalizarPropostaDados(propostaDados);
    const total = calcularTotalValoresProposta(norm.valores);
    return api.updateOrcamento(
      id,
      { proposta_dados: norm, valor: total },
      escritorioId,
    );
  },

  /** Ybyoca: proposta_dados (capa + questionário) e valor total da proposta. */
  updatePropostaOrcamentoYbyoca: async (id, propostaDados, escritorioId) => {
    if (!id || !escritorioId) {
      throw new Error(
        "id e escritorio_id obrigatórios em updatePropostaOrcamentoYbyoca",
      );
    }
    const norm = normalizarPropostaDadosYbyoca(propostaDados);
    const total = calcularTotalValoresPropostaYbyoca(norm.valores);
    return api.updateOrcamento(
      id,
      { proposta_dados: norm, valor: total },
      escritorioId,
    );
  },

  createOrcamento: async (novoOrcamento) => {
    const row = omitUndefined({
      nome: novoOrcamento.nome,
      valor: novoOrcamento.valor,
      data: novoOrcamento.data,
      status: novoOrcamento.status || "Pendente",
      escritorio_id: novoOrcamento.escritorio_id,
    });
    if (!row.escritorio_id) {
      throw new Error("escritorio_id obrigatório em createOrcamento");
    }
    const { data, error } = await supabase
      .from("orcamentos")
      .insert([row])
      .select();
    if (error) throw error;
    return data[0];
  },

  updateOrcamento: async (id, dados, escritorioId) => {
    if (!escritorioId) {
      throw new Error("escritorio_id obrigatório em updateOrcamento");
    }
    const { escritorio_id: _e, ...rest } = dados;
    const limpo = omitUndefined(rest);
    delete limpo.classe_id;
    delete limpo.prestador_id;
    const { data, error } = await supabase
      .from("orcamentos")
      .update(limpo)
      .eq("id", id)
      .eq("escritorio_id", escritorioId)
      .select();
    if (error) throw error;
    return data[0];
  },

  deleteOrcamento: async (id, escritorioId) => {
    if (!escritorioId) {
      throw new Error("escritorio_id obrigatório em deleteOrcamento");
    }
    const { error } = await supabase
      .from("orcamentos")
      .delete()
      .eq("id", id)
      .eq("escritorio_id", escritorioId);
    if (error) throw error;
  },

  loginClientePorNomeEBairro: async (nomeCliente, bairroObra) => {
    const { data, error } = await supabase.rpc("buscar_dados_cliente", {
      p_nome: nomeCliente,
      p_bairro: bairroObra,
    });
    if (error) {
      console.error("Erro na busca do cliente via RPC:", error);
      throw error;
    }
    return data && data.length > 0 ? data[0] : null;
  },

  getClientes: async (escritorioId) => {
    if (!escritorioId) return [];
    const { data, error } = await supabase
      .from("clientes")
      .select("*")
      .eq("escritorio_id", escritorioId)
      .order("data", { ascending: false });
    if (error) throw error;
    return data;
  },

  /**
   * Clientes para o select de OS.
   * Vogelkop/escritório: todos os clientes do escritório.
   * Montezuma: apenas clientes com obra ativa "Em andamento".
   * @param {string} variant
   * @param {{ incluirClienteId?: string|number|null }} [options]
   */
  listClientesOrdemServico: async (variant = "montezuma", options = {}) => {
    const incluirClienteId = options?.incluirClienteId;

    if (variant === "vogelkop") {
      const idsEscritorio = escritorioIdsClientesOrdemServico(variant);
      if (!idsEscritorio.length) return [];
      const { data, error } = await supabase
        .from("clientes")
        .select("*")
        .in("escritorio_id", idsEscritorio)
        .order("nome", { ascending: true });
      if (error) throw error;
      return Array.isArray(data) ? data : [];
    }

    const { data: obras, error: obrasError } = await supabase
      .from("obras")
      .select("cliente_id")
      .eq("active", true)
      .eq("status", "Em andamento")
      .not("cliente_id", "is", null);
    if (obrasError) throw obrasError;

    const clienteIds = new Set(
      (obras || [])
        .map((o) => o.cliente_id)
        .filter((id) => id != null && id !== ""),
    );
    if (incluirClienteId != null && incluirClienteId !== "") {
      clienteIds.add(incluirClienteId);
    }
    if (!clienteIds.size) return [];

    const { data, error } = await supabase
      .from("clientes")
      .select("*")
      .in("id", [...clienteIds])
      .order("nome", { ascending: true });
    if (error) throw error;
    return Array.isArray(data) ? data : [];
  },

  getClientesPorEscritorios: async (escritorioIds) => {
    if (!escritorioIds?.length) return [];
    const { data, error } = await supabase
      .from("clientes")
      .select("*")
      .in("escritorio_id", escritorioIds)
      .order("data", { ascending: false });
    if (error) throw error;
    return data || [];
  },

  getClienteById: async (idOuNome, options) => {
    const allowedEscritorioIds = options?.allowedEscritorioIds;

    const aplicarFiltroTenant = (row) => {
      if (!row) return null;
      if (
        allowedEscritorioIds?.length > 0 &&
        !allowedEscritorioIds.includes(row.escritorio_id)
      ) {
        return null;
      }
      return row;
    };

    if (!isNaN(idOuNome) && idOuNome !== null && idOuNome !== "") {
      const { data: rpcData, error: rpcError } = await supabase.rpc(
        "obter_cliente_por_id",
        { p_id: parseInt(idOuNome) },
      );
      if (!rpcError && rpcData && rpcData.length > 0) {
        return aplicarFiltroTenant(rpcData[0]);
      }
    }
    let query = supabase.from("clientes").select("*");
    if (!isNaN(idOuNome) && idOuNome !== null && idOuNome !== "")
      query = query.eq("id", idOuNome);
    else query = query.eq("nome", idOuNome);

    const { data, error } = await query.maybeSingle();
    if (error) throw error;
    return aplicarFiltroTenant(data);
  },

  createCliente: async (novoCliente) => {
    const row = omitUndefined({
      nome: novoCliente.nome,
      tipo: novoCliente.tipo,
      status: novoCliente.status || "Produção",
      pagamento: novoCliente.pagamento,
      valor_pago: novoCliente.valor_pago,
      escritorio_id: novoCliente.escritorio_id,
    });
    if (!row.escritorio_id) {
      throw new Error("escritorio_id obrigatório em createCliente");
    }
    const { data, error } = await supabase
      .from("clientes")
      .insert([row])
      .select();
    if (error) throw error;
    return data[0];
  },

  updateCliente: async (id, dados, escritorioId) => {
    if (!escritorioId) {
      throw new Error("escritorio_id obrigatório em updateCliente");
    }
    const limpo = sanitizeClientePayload(dados);
    const { data, error } = await supabase
      .from("clientes")
      .update(limpo)
      .eq("id", id)
      .eq("escritorio_id", escritorioId)
      .select();
    if (error) throw error;
    return data[0];
  },

  deleteCliente: async (id, escritorioId) => {
    if (!escritorioId) {
      throw new Error("escritorio_id obrigatório em deleteCliente");
    }
    const { error } = await supabase
      .from("clientes")
      .delete()
      .eq("id", id)
      .eq("escritorio_id", escritorioId);
    if (error) throw error;
  },

  uploadFotoCliente: async (clienteId, file, escritorioId) => {
    try {
      const fileExt = file.name.split(".").pop();
      const fileName = `${clienteId}-${Date.now()}.${fileExt}`;
      const { error: uploadError } = await supabase.storage
        .from("fotos_clientes")
        .upload(fileName, file);
      if (uploadError) throw uploadError;

      const { data } = supabase.storage
        .from("fotos_clientes")
        .getPublicUrl(fileName);
      const fotoUrl = data.publicUrl;
      let updateQuery = supabase
        .from("clientes")
        .update({ foto: fotoUrl })
        .eq("id", clienteId);
      if (escritorioId) {
        updateQuery = updateQuery.eq("escritorio_id", escritorioId);
      }
      const { error: updateError } = await updateQuery;
      if (updateError) throw updateError;
      return { fotoUrl };
    } catch (error) {
      console.error("Erro completo na função de upload:", error);
      throw error;
    }
  },

  getTarefasGlobaisMontezuma: async () => {
    const selectBase = `
        *,
        criador:usuarios!tarefas_criador_id_fkey(nome, escritorio),
        tarefa_responsaveis(
          usuario_id,
          usuarios(id, nome, foto)
        )
      `;
    const selectComFkHint = `
        *,
        criador:usuarios!tarefas_criador_id_fkey(nome, escritorio),
        tarefa_responsaveis(
          usuario_id,
          usuarios!usuario_id(id, nome, foto)
        )
      `;
    const selectSemFoto = `
        *,
        criador:usuarios!tarefas_criador_id_fkey(nome, escritorio),
        tarefa_responsaveis(
          usuario_id,
          usuarios(id, nome)
        )
      `;
    const selectSemFotoFk = `
        *,
        criador:usuarios!tarefas_criador_id_fkey(nome, escritorio),
        tarefa_responsaveis(
          usuario_id,
          usuarios!usuario_id(id, nome)
        )
      `;
    let { data, error } = await supabase.from("tarefas").select(selectBase);
    if (error) {
      let r = await supabase.from("tarefas").select(selectComFkHint);
      if (r.error) r = await supabase.from("tarefas").select(selectSemFoto);
      if (r.error) r = await supabase.from("tarefas").select(selectSemFotoFk);
      if (r.error) throw r.error;
      data = r.data;
    }
    return Array.isArray(data) ? data : [];
  },

  getTarefasGlobaisMontezumaMinhasResponsavel: async (usuarioId) => {
    if (!usuarioId) return [];
    const uid = String(usuarioId);

    const selectInnerBase = `
        *,
        criador:usuarios!tarefas_criador_id_fkey(nome, escritorio),
        tarefa_responsaveis!inner(
          usuario_id,
          usuarios(id, nome, foto)
        )
      `;
    const selectInnerFkHint = `
        *,
        criador:usuarios!tarefas_criador_id_fkey(nome, escritorio),
        tarefa_responsaveis!inner(
          usuario_id,
          usuarios!usuario_id(id, nome, foto)
        )
      `;
    const selectInnerSemFoto = `
        *,
        criador:usuarios!tarefas_criador_id_fkey(nome, escritorio),
        tarefa_responsaveis!inner(
          usuario_id,
          usuarios(id, nome)
        )
      `;
    const selectInnerSemFotoFk = `
        *,
        criador:usuarios!tarefas_criador_id_fkey(nome, escritorio),
        tarefa_responsaveis!inner(
          usuario_id,
          usuarios!usuario_id(id, nome)
        )
      `;

    const filtroResp = (q) => q.eq("tarefa_responsaveis.usuario_id", uid);

    let { data, error } = await filtroResp(
      supabase.from("tarefas").select(selectInnerBase),
    );
    if (error) {
      let r = await filtroResp(
        supabase.from("tarefas").select(selectInnerFkHint),
      );
      if (r.error) {
        r = await filtroResp(
          supabase.from("tarefas").select(selectInnerSemFoto),
        );
      }
      if (r.error) {
        r = await filtroResp(
          supabase.from("tarefas").select(selectInnerSemFotoFk),
        );
      }
      if (r.error) throw r.error;
      data = r.data;
    }

    const rows = Array.isArray(data) ? data : [];
    const porId = new Map();
    for (const row of rows) {
      if (row?.id != null && !porId.has(String(row.id))) {
        porId.set(String(row.id), row);
      }
    }
    return [...porId.values()];
  },

  getTarefasEscritorio: async (escritorioId) => {
    if (!escritorioId) return [];
    const { data, error } = await supabase
      .from("tarefas")
      .select("*, responsaveis:tarefa_responsaveis(usuario_id)")
      .eq("escritorio_id", escritorioId)
      .order("data_conclusao", { ascending: true });
    if (error) throw error;
    return Array.isArray(data) ? data : [];
  },

  getUsuariosTarefaEscritorio: async (escritorioId) => {
    if (!escritorioId) return [];
    const { data, error } = await supabase
      .from("usuarios")
      .select("id, nome, tipo, escritorio_id")
      .eq("escritorio_id", escritorioId)
      .order("nome", { ascending: true });
    if (error) throw error;
    return Array.isArray(data) ? data : [];
  },

  createTarefaEscritorio: async (payload) => {
    if (!payload?.escritorio_id) {
      throw new Error("escritorio_id obrigatório em createTarefaEscritorio");
    }
    const responsaveis = Array.isArray(payload.responsaveis)
      ? payload.responsaveis.map(String).filter(Boolean)
      : [];
    const row = omitUndefined({
      titulo: payload.titulo,
      descricao: payload.descricao ?? null,
      data_conclusao: payload.data_conclusao,
      prioridade: payload.prioridade || "Média",
      status: normalizarStatusTarefa(payload.status),
      criador_id: payload.criador_id,
      gestor_id: payload.gestor_id ?? null,
      escritorio_id: payload.escritorio_id,
      subtarefas: payload.subtarefas,
    });
    if (!Array.isArray(row.subtarefas) || row.subtarefas.length === 0) {
      delete row.subtarefas;
    }

    const { data, error } = await supabase
      .from("tarefas")
      .insert(row)
      .select("id, escritorio_id")
      .single();
    if (error) throw error;
    if (!data?.id) throw new Error("ID da tarefa não retornado.");

    if (responsaveis.length > 0) {
      const { error: errResp } = await supabase
        .from("tarefa_responsaveis")
        .insert(
          responsaveis.map((uid) => ({
            tarefa_id: data.id,
            usuario_id: uid,
          })),
        );
      if (errResp) throw errResp;
    }

    return data;
  },

  updateTarefaEscritorio: async (id, dados, escritorioId) => {
    if (!escritorioId) {
      throw new Error("escritorio_id obrigatório em updateTarefaEscritorio");
    }
    const responsaveis = Array.isArray(dados?.responsaveis)
      ? dados.responsaveis.map(String).filter(Boolean)
      : null;

    const limpo = { ...dados };
    delete limpo.id;
    delete limpo.escritorio_id;
    delete limpo.criador_id;
    delete limpo.responsaveis;
    if ("status" in limpo) {
      limpo.status = normalizarStatusTarefa(limpo.status);
    }
    const cleaned = omitUndefined(limpo);

    const { data, error } = await supabase
      .from("tarefas")
      .update(cleaned)
      .eq("id", id)
      .eq("escritorio_id", escritorioId)
      .select("id")
      .single();
    if (error) throw error;

    if (responsaveis) {
      const { error: errDel } = await supabase
        .from("tarefa_responsaveis")
        .delete()
        .eq("tarefa_id", id);
      if (errDel) throw errDel;

      if (responsaveis.length > 0) {
        const { error: errIns } = await supabase
          .from("tarefa_responsaveis")
          .insert(
            responsaveis.map((uid) => ({
              tarefa_id: id,
              usuario_id: uid,
            })),
          );
        if (errIns) throw errIns;
      }
    }

    return data;
  },

  deleteTarefaEscritorio: async (id, escritorioId) => {
    if (!escritorioId) {
      throw new Error("escritorio_id obrigatório em deleteTarefaEscritorio");
    }
    const { data: row, error: errSel } = await supabase
      .from("tarefas")
      .select("id")
      .eq("id", id)
      .eq("escritorio_id", escritorioId)
      .maybeSingle();
    if (errSel) throw errSel;
    if (!row) throw new Error("Tarefa não encontrada ou acesso negado.");

    const { error: errResp } = await supabase
      .from("tarefa_responsaveis")
      .delete()
      .eq("tarefa_id", id);
    if (errResp) throw errResp;

    const { error: errT } = await supabase
      .from("tarefas")
      .delete()
      .eq("id", id)
      .eq("escritorio_id", escritorioId);
    if (errT) throw errT;
  },

  getTarefaProgresso: async (tarefaId) => {
    if (!tarefaId) return [];
    const { data, error } = await supabase
      .from("tarefa_progresso")
      .select("*, usuarios(nome)")
      .eq("tarefa_id", tarefaId)
      .order("criado_em", { ascending: true });
    if (error) throw error;
    return Array.isArray(data) ? data : [];
  },

  addTarefaProgresso: async (tarefaId, usuarioId, mensagem) => {
    const texto = String(mensagem ?? "").trim();
    if (!tarefaId || !usuarioId || !texto) {
      throw new Error(
        "mensagem e identificação obrigatórios para registrar progresso.",
      );
    }
    const { data, error } = await supabase.from("tarefa_progresso").insert({
      tarefa_id: tarefaId,
      usuario_id: usuarioId,
      mensagem: texto,
    });
    if (error) throw error;
    return data;
  },

  getObras: async () => {
    let query = supabase
      .from("obras")
      .select(
        `*, materiais:relatorio_materiais(${MATERIAIS_SELECT_COM_AP}), maoDeObra:relatorio_mao_de_obra(*, prestadores(nome)), locacoes:relatorio_locacoes(*), extrato:relatorio_extrato(*), clientes!cliente_id(nome, tipo)`,
      )
      .eq("active", true)
      .order("created_at", { ascending: false });
    const { data, error } = await query;
    if (error) throw error;
    return (data || []).map((obra) => ({
      ...obra,
      materiais: anexarStatusPagamentoFornecedor(
        normalizarMateriaisLista(obra.materiais),
      ),
    }));
  },

  listUsuariosDiretoria: async () => {
    const { data, error } = await supabase
      .from("usuarios")
      .select("id, nome, tipo")
      .eq("tipo", "diretoria")
      .order("nome", { ascending: true });
    if (error) throw error;
    return data || [];
  },

  createObra: async (novaObra) => {
    const modalidade =
      novaObra.modalidade === "gestao" ? "gestao" : "empreitada";
    const payload = omitUndefined({
      cliente: novaObra.cliente,
      local: novaObra.local,
      status: "Aguardando iniciação",
      active: true,
      cliente_id: novaObra.cliente_id,
      responsavel_id: novaObra.responsavel_id || null,
      modalidade,
      data: novaObra.data || null,
    });
    const { data, error } = await supabase
      .from("obras")
      .insert([payload])
      .select();
    if (error) throw error;
    return data[0];
  },

  /** Retorna a obra ativa mais recente vinculada ao cliente, ou null. */
  getObraAtivaPorClienteId: async (clienteId) => {
    if (clienteId == null || clienteId === "") return null;
    const { data, error } = await supabase
      .from("obras")
      .select("id, cliente, local, status, cliente_id, active")
      .eq("cliente_id", clienteId)
      .eq("active", true)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw error;
    return data;
  },

  /**
   * Garante uma obra ativa para o cliente: reutiliza existente ou cria nova.
   * @returns {{ obra: object, created: boolean }}
   */
  ensureObraForCliente: async (dados) => {
    const clienteId = dados?.cliente_id;
    const existente = await api.getObraAtivaPorClienteId(clienteId);
    if (existente) return { obra: existente, created: false };

    const obra = await api.createObra(dados);
    return { obra, created: true };
  },

  updateObra: async (id, dados) => {
    const { data, error } = await supabase
      .from("obras")
      .update(dados)
      .eq("id", id)
      .select();
    if (error) throw error;
    return data[0];
  },

  deleteObra: async (id) => {
    const { error } = await supabase
      .from("obras")
      .update({ active: false })
      .eq("id", id);
    if (error) throw error;
  },

  updateEtapasObra: async (idObra, etapasFormatadas) => {
    const { data, error } = await supabase
      .from("obras")
      .update({ etapas_selecionadas: etapasFormatadas })
      .eq("id", idObra);
    if (error) throw error;
    return data;
  },

  deleteMaterial: async (id) => {
    const { error } = await supabase
      .from("relatorio_materiais")
      .delete()
      .eq("id", id);
    if (error) throw error;
    await supabase.from("relatorio_extrato").delete().eq("material_id", id);
  },

  deleteMaoDeObra: async (id) => {
    const { error } = await supabase
      .from("relatorio_mao_de_obra")
      .delete()
      .eq("id", id);
    if (error) throw error;
    await supabase.from("relatorio_extrato").delete().eq("mao_de_obra_id", id);
  },

  addLocacao: async (dados) => {
    const obraId = dados?.obra_id;
    const equipamento = normalizarNomeMaterial(dados?.equipamento);
    const quantidade = Number(dados?.quantidade);
    const tipoPeriodo = String(dados?.tipo_periodo || "").trim();
    const periodo = Number(dados?.periodo);
    const solicitante = String(dados?.solicitante || "").trim();
    const tiposValidos = new Set(["Diário", "Semanal", "Mensal", "Anual"]);

    if (obraId == null || obraId === "") {
      throw new Error("Obra inválida para lançar locação.");
    }
    if (!equipamento) {
      throw new Error("Informe o equipamento.");
    }
    if (!Number.isFinite(quantidade) || quantidade <= 0) {
      throw new Error("Quantidade inválida.");
    }
    if (!tiposValidos.has(tipoPeriodo)) {
      throw new Error("Tipo de período inválido.");
    }
    if (!Number.isFinite(periodo) || periodo <= 0) {
      throw new Error("Período inválido.");
    }
    if (!solicitante) {
      throw new Error("Selecione o solicitante.");
    }

    const dataColeta =
      dados.data_coleta || new Date().toISOString().split("T")[0];

    const periodoInt = Math.trunc(periodo);
    const baseColeta = new Date(`${dataColeta}T12:00:00`);
    if (tipoPeriodo === "Diário") {
      baseColeta.setDate(baseColeta.getDate() + periodoInt);
    } else if (tipoPeriodo === "Semanal") {
      baseColeta.setDate(baseColeta.getDate() + periodoInt * 7);
    } else if (tipoPeriodo === "Mensal") {
      baseColeta.setMonth(baseColeta.getMonth() + periodoInt);
    } else if (tipoPeriodo === "Anual") {
      baseColeta.setFullYear(baseColeta.getFullYear() + periodoInt);
    }
    const yyyy = baseColeta.getFullYear();
    const mm = String(baseColeta.getMonth() + 1).padStart(2, "0");
    const dd = String(baseColeta.getDate()).padStart(2, "0");
    const dataVencimentoCalc = `${yyyy}-${mm}-${dd}`;

    const { data, error } = await supabase
      .from("relatorio_locacoes")
      .insert([
        {
          obra_id: obraId,
          equipamento,
          quantidade,
          tipo_periodo: tipoPeriodo,
          periodo: periodoInt,
          solicitante,
          data_coleta: dataColeta,
          data_vencimento: dataVencimentoCalc,
          valor: Number(dados.valor) || 0,
          status: "Solicitado",
          status_financeiro: "Aguardando pagamento",
          etapa_nome: dados.etapa_nome || null,
        },
      ])
      .select();
    if (error) throw error;
    return data[0];
  },

  updateLocacaoStatus: async (id, novoStatus) => {
    const { data, error } = await supabase
      .from("relatorio_locacoes")
      .update({ status: novoStatus })
      .eq("id", id)
      .select();
    if (error) throw error;
    return data[0];
  },

  updateLocacaoValor: async (id, novoValor) => {
    const { data, error } = await supabase
      .from("relatorio_locacoes")
      .update({ valor: novoValor })
      .eq("id", id)
      .select();
    if (error) throw error;
    return data[0];
  },

  updateLocacaoSolicitante: async (id, novoSolicitante) => {
    const solicitante = String(novoSolicitante ?? "").trim();
    if (!solicitante) {
      throw new Error("Solicitante inválido.");
    }
    const { data, error } = await supabase
      .from("relatorio_locacoes")
      .update({ solicitante })
      .eq("id", id)
      .select();
    if (error) throw error;
    return data[0];
  },

  updateLocacaoFornecedor: async (id, novoFornecedorId) => {
    const fid = novoFornecedorId || null;
    let fornecedorNome = null;
    if (fid) {
      const { data: fornecedor } = await supabase
        .from("fornecedores")
        .select("nome")
        .eq("id", fid)
        .maybeSingle();
      fornecedorNome = fornecedor?.nome || null;
    }
    const { data, error } = await supabase
      .from("relatorio_locacoes")
      .update({
        fornecedor_id: fid,
        fornecedor: fornecedorNome,
      })
      .eq("id", id)
      .select();
    if (error) throw error;
    return data[0];
  },

  updateLocacaoDataVencimento: async (id, dataVencimento) => {
    const { data, error } = await supabase
      .from("relatorio_locacoes")
      .update({ data_vencimento: dataVencimento ?? null })
      .eq("id", id)
      .select();
    if (error) throw error;
    return data[0];
  },

  updateLocacaoDataColeta: async (id, dataColeta, dataVencimentoCalculada) => {
    const payload = { data_coleta: dataColeta ?? null };
    if (typeof dataVencimentoCalculada !== "undefined") {
      payload.data_vencimento = dataVencimentoCalculada;
    }
    const { data, error } = await supabase
      .from("relatorio_locacoes")
      .update(payload)
      .eq("id", id)
      .select();
    if (error) throw error;
    return data[0];
  },

  deleteLocacao: async (id) => {
    await supabase.from("relatorio_extrato").delete().eq("locacao_id", id);
    const { error } = await supabase
      .from("relatorio_locacoes")
      .delete()
      .eq("id", id);
    if (error) throw error;
  },

  validarLocacao: async (id, dadosOriginais) => {
    const { error } = await supabase
      .from("relatorio_locacoes")
      .update({ validacao: 1 })
      .eq("id", id);
    if (error) throw error;

    const valorParaExtrato = Number(dadosOriginais?.valor) || 0;
    const descricao = [
      dadosOriginais?.equipamento,
      dadosOriginais?.fornecedor ? `(${dadosOriginais.fornecedor})` : null,
    ]
      .filter(Boolean)
      .join(" ");

    const { error: errorExtrato } = await supabase
      .from("relatorio_extrato")
      .insert([
        {
          obra_id: dadosOriginais.obra_id,
          locacao_id: id,
          descricao: descricao || "Locação",
          tipo: "Locação",
          quantidade: String(dadosOriginais?.quantidade ?? "1"),
          data:
            dadosOriginais?.data_coleta ||
            dadosOriginais?.data_solicitacao ||
            new Date().toISOString(),
          valor: valorParaExtrato,
          validacao: 0,
          status_financeiro:
            dadosOriginais?.status_financeiro || "Aguardando pagamento",
          etapa_nome: dadosOriginais?.etapa_nome || null,
        },
      ]);
    if (errorExtrato) throw errorExtrato;
    return true;
  },

  getObraComCliente: async (id) => {
    if (id == null || id === "") return null;
    const { data: obra, error } = await supabase
      .from("obras")
      .select("id, local, cliente, cliente_id, etapas_selecionadas")
      .eq("id", id)
      .maybeSingle();
    if (error) throw error;
    if (!obra) return null;

    let cliente = null;
    if (obra.cliente_id != null) {
      const { data, error: errC } = await supabase
        .from("clientes")
        .select(OBRA_PEDIDO_CLIENTE_SELECT)
        .eq("id", obra.cliente_id)
        .maybeSingle();
      if (!errC) cliente = data;
    }
    if (!cliente) {
      const { data, error: errObra } = await supabase
        .from("clientes")
        .select(OBRA_PEDIDO_CLIENTE_SELECT)
        .eq("obra_id", id)
        .maybeSingle();
      if (!errObra) cliente = data;
    }
    const etapasOriginais = obra.etapas_selecionadas || [];
    const etapas = inserirEtapaMurosSeFaltar(etapasOriginais);
    if (etapas !== etapasOriginais) {
      supabase
        .from("obras")
        .update({ etapas_selecionadas: etapas })
        .eq("id", id)
        .then();
    }
    return { ...obra, etapas_selecionadas: etapas, clientes: cliente };
  },

  getObraById: async (id) => {
    const { data, error } = await supabase
      .from("obras")
      .select(
        `*, materiais:relatorio_materiais(${MATERIAIS_SELECT_COM_AP}), maoDeObra:relatorio_mao_de_obra(*, prestadores(nome)), locacoes:relatorio_locacoes(*), relatorioExtrato:relatorio_extrato(*), clientes!cliente_id(*)`,
      )
      .eq("id", id)
      .maybeSingle();
    if (error) throw error;
    if (!data)
      throw new Error("Obra não encontrada ou sem permissão de acesso.");

    let responsavelRow = null;
    if (data.responsavel_id) {
      const { data: u, error: errU } = await supabase
        .from("usuarios")
        .select("id, nome, tipo")
        .eq("id", data.responsavel_id)
        .maybeSingle();
      if (!errU && u) responsavelRow = u;
    }

    const relatorioOrdenado = (data.relatorioExtrato || []).sort(
      (a, b) => new Date(b.data) - new Date(a.data),
    );

    const { data: lotesPagamento, error: errorLotes } = await supabase
      .from("obra_lotes_pagamento")
      .select("*, itens:obra_lote_itens(*)")
      .eq("obra_id", id)
      .order("numero", { ascending: false });
    if (errorLotes) {
      console.error("Erro ao buscar lotes de pagamento:", errorLotes);
    }

    let movimentacoes = [];
    try {
      movimentacoes = await api.getMovimentacoesObra(id);
    } catch (errorMov) {
      console.error("Erro ao buscar movimentações da obra:", errorMov);
    }

    let etapas = data.etapas_selecionadas || [];
    let persistirEtapas = false;

    if (data.clientes?.tipo?.toLowerCase() === "reforma" && etapas.length > 0) {
      const temDemolicao = etapas.some((e) => e.nome === "Demolição");
      if (!temDemolicao) {
        etapas = [
          { nome: "Demolição", progresso: 0, status: "pendente" },
          ...etapas,
        ];
        persistirEtapas = true;
      }
    }

    const etapasComMuros = inserirEtapaMurosSeFaltar(etapas);
    if (etapasComMuros !== etapas) {
      etapas = etapasComMuros;
      persistirEtapas = true;
    }

    if (persistirEtapas) {
      supabase
        .from("obras")
        .update({ etapas_selecionadas: etapas })
        .eq("id", id)
        .then();
    }

    return {
      ...data,
      ...(responsavelRow ? { responsavel: responsavelRow } : {}),
      etapas_selecionadas: etapas,
      materiais: anexarStatusPagamentoFornecedor(
        normalizarMateriaisLista(data.materiais || []),
      ),
      maoDeObra: data.maoDeObra || [],
      locacoes: (data.locacoes || []).map((l) =>
        l?.equipamento != null
          ? { ...l, equipamento: normalizarNomeMaterial(l.equipamento) }
          : l,
      ),
      relatorioExtrato: relatorioOrdenado,
      lotesPagamento: lotesPagamento || [],
      movimentacoes: movimentacoes || [],
      processos: data.clientes || [],
    };
  },

  getMovimentacoesObra: async (obraId) => {
    const { data, error } = await supabase
      .from("obra_movimentacoes")
      .select(
        "*, obra_contra:obras!obra_movimentacoes_obra_contra_id_fkey(id, cliente, local)",
      )
      .eq("obra_id", obraId)
      .order("data", { ascending: false })
      .order("created_at", { ascending: false });
    if (error) throw error;
    return data || [];
  },

  createEntradaObra: async ({ obra_id, valor, descricao, data }) => {
    const valorNum = parseFloat(valor);
    if (!obra_id) throw new Error("obra_id obrigatório");
    if (!Number.isFinite(valorNum) || valorNum <= 0) {
      throw new Error("Valor da entrada deve ser maior que zero");
    }
    const {
      data: { user },
    } = await supabase.auth.getUser();
    const { data: row, error } = await supabase
      .from("obra_movimentacoes")
      .insert([
        {
          obra_id,
          tipo: "entrada",
          valor: valorNum,
          descricao: descricao?.trim() || null,
          data: data || new Date().toISOString().split("T")[0],
          created_by: user?.id || null,
        },
      ])
      .select(
        "*, obra_contra:obras!obra_movimentacoes_obra_contra_id_fkey(id, cliente, local)",
      )
      .single();
    if (error) throw error;
    return row;
  },

  transferirSaldoObra: async ({
    obra_origem_id,
    obra_destino_id,
    valor,
    descricao,
    data,
  }) => {
    const valorNum = parseFloat(valor);
    if (!obra_origem_id || !obra_destino_id) {
      throw new Error("Obras de origem e destino são obrigatórias");
    }
    if (!Number.isFinite(valorNum) || valorNum <= 0) {
      throw new Error("Valor da transferência deve ser maior que zero");
    }
    const { data: grupoId, error } = await supabase.rpc(
      "transferir_saldo_obra",
      {
        p_obra_origem_id: obra_origem_id,
        p_obra_destino_id: obra_destino_id,
        p_valor: valorNum,
        p_descricao: descricao?.trim() || null,
        p_data: data || new Date().toISOString().split("T")[0],
      },
    );
    if (error) {
      const msg = error.message || "";
      if (/saldo insuficiente/i.test(msg)) {
        throw new Error(msg.replace(/^.*Saldo insuficiente/i, "Saldo insuficiente"));
      }
      throw error;
    }
    return grupoId;
  },

  registrarEmprestimoPessoa: async ({
    obra_id,
    pessoa,
    sentido,
    valor,
    descricao,
    data,
  }) => {
    const valorNum = parseFloat(valor);
    const pessoaNome = String(pessoa || "").trim();
    if (!obra_id) throw new Error("obra_id obrigatório");
    if (!pessoaNome) throw new Error("Nome da pessoa é obrigatório");
    if (sentido !== "emprestar" && sentido !== "receber") {
      throw new Error("Sentido deve ser emprestar ou receber");
    }
    if (!Number.isFinite(valorNum) || valorNum <= 0) {
      throw new Error("Valor do empréstimo deve ser maior que zero");
    }
    const { data: grupoId, error } = await supabase.rpc(
      "registrar_emprestimo_pessoa",
      {
        p_obra_id: obra_id,
        p_pessoa: pessoaNome,
        p_sentido: sentido,
        p_valor: valorNum,
        p_descricao: descricao?.trim() || null,
        p_data: data || new Date().toISOString().split("T")[0],
      },
    );
    if (error) {
      const msg = error.message || "";
      if (/saldo insuficiente/i.test(msg)) {
        throw new Error(msg.replace(/^.*Saldo insuficiente/i, "Saldo insuficiente"));
      }
      throw error;
    }
    return grupoId;
  },

  registrarEmprestimoEscritorio: async ({
    obra_id,
    escritorio_id,
    sentido,
    valor,
    descricao,
    data,
  }) => {
    const valorNum = parseFloat(valor);
    if (!obra_id) throw new Error("obra_id obrigatório");
    if (!escritorio_id) throw new Error("Escritório é obrigatório");
    if (sentido === "emprestar") {
      throw new Error(
        "Escritório e Montezuma não tomam empréstimo de obra",
      );
    }
    if (sentido !== "receber") {
      throw new Error("Sentido deve ser receber");
    }
    if (!Number.isFinite(valorNum) || valorNum <= 0) {
      throw new Error("Valor do empréstimo deve ser maior que zero");
    }
    const { data: grupoId, error } = await supabase.rpc(
      "registrar_emprestimo_escritorio",
      {
        p_obra_id: obra_id,
        p_escritorio_id: escritorio_id,
        p_sentido: sentido,
        p_valor: valorNum,
        p_descricao: descricao?.trim() || null,
        p_data: data || new Date().toISOString().split("T")[0],
      },
    );
    if (error) {
      const msg = error.message || "";
      if (/saldo insuficiente/i.test(msg)) {
        throw new Error(msg.replace(/^.*Saldo insuficiente/i, "Saldo insuficiente"));
      }
      throw error;
    }
    return grupoId;
  },

  registrarEmprestimo: async ({
    origem_tipo,
    origem_escritorio_id,
    origem_obra_id,
    destino_tipo,
    destino_escritorio_id,
    destino_obra_id,
    valor,
    descricao,
    data,
  }) => {
    const valorNum = parseFloat(valor);
    if (!Number.isFinite(valorNum) || valorNum <= 0) {
      throw new Error("Valor do empréstimo deve ser maior que zero");
    }
    if (origem_tipo === "obra" && destino_tipo === "escritorio") {
      throw new Error(
        "Escritório e Montezuma não tomam empréstimo de obra",
      );
    }
    const { data: id, error } = await supabase.rpc("registrar_emprestimo", {
      p_origem_tipo: origem_tipo,
      p_origem_escritorio_id: origem_escritorio_id || null,
      p_origem_obra_id: origem_obra_id ?? null,
      p_destino_tipo: destino_tipo,
      p_destino_escritorio_id: destino_escritorio_id || null,
      p_destino_obra_id: destino_obra_id ?? null,
      p_valor: valorNum,
      p_descricao: descricao?.trim() || null,
      p_data: data || new Date().toISOString().split("T")[0],
    });
    if (error) {
      const msg = error.message || "";
      if (/saldo insuficiente/i.test(msg)) {
        throw new Error(msg.replace(/^.*Saldo insuficiente/i, "Saldo insuficiente"));
      }
      throw error;
    }
    return id;
  },

  amortizarEmprestimo: async ({ emprestimo_id, valor, descricao, data }) => {
    const valorNum = parseFloat(valor);
    if (!emprestimo_id) throw new Error("Empréstimo é obrigatório");
    if (!Number.isFinite(valorNum) || valorNum <= 0) {
      throw new Error("Valor deve ser maior que zero");
    }
    const { data: id, error } = await supabase.rpc("amortizar_emprestimo", {
      p_emprestimo_id: emprestimo_id,
      p_valor: valorNum,
      p_descricao: descricao?.trim() || null,
      p_data: data || new Date().toISOString().split("T")[0],
    });
    if (error) {
      const msg = error.message || "";
      if (/saldo insuficiente/i.test(msg)) {
        throw new Error(msg.replace(/^.*Saldo insuficiente/i, "Saldo insuficiente"));
      }
      throw error;
    }
    return id;
  },

  atualizarEmprestimo: async ({ emprestimo_id, valor, descricao, data }) => {
    const valorNum = parseFloat(valor);
    if (!emprestimo_id) throw new Error("Empréstimo é obrigatório");
    if (!Number.isFinite(valorNum) || valorNum <= 0) {
      throw new Error("Valor deve ser maior que zero");
    }
    const { data: id, error } = await supabase.rpc("atualizar_emprestimo", {
      p_emprestimo_id: emprestimo_id,
      p_valor: valorNum,
      p_descricao: descricao?.trim() || null,
      p_data: data || new Date().toISOString().split("T")[0],
    });
    if (error) {
      const msg = error.message || "";
      if (/saldo insuficiente/i.test(msg)) {
        throw new Error(msg.replace(/^.*Saldo insuficiente/i, "Saldo insuficiente"));
      }
      throw error;
    }
    return id;
  },

  excluirEmprestimo: async (emprestimo_id) => {
    if (!emprestimo_id) throw new Error("Empréstimo é obrigatório");
    const { error } = await supabase.rpc("excluir_emprestimo", {
      p_emprestimo_id: emprestimo_id,
    });
    if (error) {
      const msg = error.message || "";
      if (/saldo insuficiente/i.test(msg)) {
        throw new Error(msg.replace(/^.*Saldo insuficiente/i, "Saldo insuficiente"));
      }
      throw error;
    }
  },

  getEmprestimos: async ({ escritorioId, obraId, apenasAbertos = true } = {}) => {
    const select = `
      *,
      origem_escritorio:escritorios!emprestimos_origem_escritorio_id_fkey(id, nome),
      destino_escritorio:escritorios!emprestimos_destino_escritorio_id_fkey(id, nome),
      origem_obra:obras!emprestimos_origem_obra_id_fkey(id, cliente, local),
      destino_obra:obras!emprestimos_destino_obra_id_fkey(id, cliente, local)
    `;
    let query = supabase
      .from("emprestimos")
      .select(select)
      .order("data", { ascending: false })
      .order("created_at", { ascending: false });

    if (apenasAbertos) {
      query = query.gt("saldo_aberto", 0);
    }
    if (escritorioId) {
      query = query.or(
        `origem_escritorio_id.eq.${escritorioId},destino_escritorio_id.eq.${escritorioId}`,
      );
    }
    if (obraId != null) {
      query = query.or(
        `origem_obra_id.eq.${obraId},destino_obra_id.eq.${obraId}`,
      );
    }

    const { data, error } = await query;
    if (error) throw error;
    return data || [];
  },

  listObrasResumo: async () => {
    const { data, error } = await supabase
      .from("obras")
      .select("id, cliente, local")
      .eq("active", true)
      .order("cliente", { ascending: true });
    if (error) throw error;
    return data || [];
  },

  updateMaterialStatus: async (id, novoStatus) => {
    const { data, error } = await supabase
      .from("relatorio_materiais")
      .update({ status: novoStatus })
      .eq("id", id)
      .select();
    if (error) throw error;
    return data[0];
  },


  /** Status financeiro Montezuma → prestador (contas a pagar). */
  updateContaPagarPrestadorStatus: async (id, novoStatus) => {
    const statusPago = isStatusApPago(novoStatus);
    const status = statusPago ? STATUS_AP_PAGO : STATUS_AP_AGUARDANDO;
    const { data, error } = await supabase
      .from("contas_pagar_prestador")
      .update({
        status_pagamento: status,
        data_pagamento: statusPago ? new Date().toISOString() : null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", id)
      .select("*")
      .single();
    if (error) throw error;
    return mapContaPagarPrestadorParaItemFinanceiro(data);
  },

  updateContasPagarPrestadorStatusInIds: async (ids, novoStatus) => {
    const lista = (Array.isArray(ids) ? ids : []).filter((id) => id != null);
    if (!lista.length) return [];
    const statusPago = isStatusApPago(novoStatus);
    const status = statusPago ? STATUS_AP_PAGO : STATUS_AP_AGUARDANDO;
    const { data, error } = await supabase
      .from("contas_pagar_prestador")
      .update({
        status_pagamento: status,
        data_pagamento: statusPago ? new Date().toISOString() : null,
        updated_at: new Date().toISOString(),
      })
      .in("id", lista)
      .select("*");
    if (error) throw error;
    return (data || []).map(mapContaPagarPrestadorParaItemFinanceiro);
  },

  /** Status financeiro Montezuma → fornecedor (contas a pagar). */
  updateMaterialStatusFinanceiro: async (id, novoStatus) => {
    return api.updateContaPagarStatus(id, novoStatus);
  },

  updateMateriaisStatusFinanceiroInIds: async (ids, novoStatus) => {
    return api.updateContasPagarStatusInIds(ids, novoStatus);
  },

  updateContaPagarStatus: async (id, novoStatus) => {
    const statusPago = isStatusApPago(novoStatus);
    const status = statusPago ? STATUS_AP_PAGO : STATUS_AP_AGUARDANDO;
    const { data, error } = await supabase
      .from("contas_pagar_fornecedor")
      .update({
        status_pagamento: status,
        data_pagamento: statusPago ? new Date().toISOString() : null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", id)
      .select("*")
      .single();
    if (error) throw error;
    return mapContaPagarParaItemFinanceiro(data);
  },

  updateContasPagarStatusInIds: async (ids, novoStatus) => {
    const lista = (Array.isArray(ids) ? ids : []).filter((id) => id != null);
    if (!lista.length) return [];
    const statusPago = isStatusApPago(novoStatus);
    const status = statusPago ? STATUS_AP_PAGO : STATUS_AP_AGUARDANDO;
    const { data, error } = await supabase
      .from("contas_pagar_fornecedor")
      .update({
        status_pagamento: status,
        data_pagamento: statusPago ? new Date().toISOString() : null,
        updated_at: new Date().toISOString(),
      })
      .in("id", lista)
      .select("*");
    if (error) throw error;
    return (data || []).map(mapContaPagarParaItemFinanceiro);
  },

  
  getMateriaisFinanceiro: async () => {
    const { data, error } = await supabase
      .from("contas_pagar_fornecedor")
      .select(
        `
        id, material_id, descricao, valor, status_pagamento, data_vencimento, data_pagamento,
        obra_id, fornecedor_id,
        fornecedores ( id, nome ),
        obras ( id, cliente, local )
      `,
      )
      .order("data_vencimento", { ascending: true, nullsFirst: false });
    if (error) throw error;
    return (data || [])
      .map(mapContaPagarParaItemFinanceiro)
  },

  getEmprestimosObrasGlobais: async () => {
    const { data, error } = await supabase
      .from("obra_movimentacoes")
      .select(
        `
        id, tipo, valor, data, pessoa_contra, escritorio_contra_id, obra_id, obra_contra_id, transferencia_grupo_id,
        obra:obras!obra_movimentacoes_obra_id_fkey(id, cliente, local),
        obra_contra:obras!obra_movimentacoes_obra_contra_id_fkey(id, cliente, local)
      `,
      )
      .in("tipo", ["transferencia_saida", "transferencia_entrada"])
      .order("data", { ascending: false });
    if (error) throw error;
    return data || [];
  },

  updateMaterialFornecedor: async (id, novoFornecedorId) => {
    const fid = novoFornecedorId || null;
    if (!fid) {
      const { data: existing, error: errFind } = await supabase
        .from("contas_pagar_fornecedor")
        .select("id, status_pagamento")
        .eq("material_id", id)
        .maybeSingle();
      if (errFind) throw errFind;
      if (existing && isStatusApPago(existing.status_pagamento)) {
        const e = new Error(
          "Não é possível remover o fornecedor: a conta a pagar já está marcada como paga.",
        );
        e.code = "AP_PAGA";
        throw e;
      }
    }

    const { data, error } = await supabase
      .from("relatorio_materiais")
      .update({ fornecedor_id: fid })
      .eq("id", id)
      .select("*");
    if (error) throw error;
    const materialAtualizado = data[0];

    if (!fid) {
      await removeContaPagarIfAguardando(id);
    } else if (materialAtualizado?.fornecedor_id) {
      await upsertContaPagarFromMaterial(materialAtualizado);
    }
    return materialAtualizado;
  },

  updateMaterialValor: async (id, novoValor) => {
    const { data, error } = await supabase
      .from("relatorio_materiais")
      .update({ valor: novoValor })
      .eq("id", id)
      .select("*");
    if (error) throw error;
    const materialAtualizado = data[0];

    if (materialAtualizado) {
      if (materialAtualizado.fornecedor_id) {
        await upsertContaPagarFromMaterial(materialAtualizado);
      }
      await upsertExtratoFromMaterial(materialAtualizado);
    }
    return materialAtualizado;
  },

  updateMaterialEtapa: async (id, etapaNome) => {
    const etapa = etapaNome ? String(etapaNome).trim() : null;
    const { data, error } = await supabase
      .from("relatorio_materiais")
      .update({ etapa_nome: etapa })
      .eq("id", id)
      .select();
    if (error) throw error;
    await supabase
      .from("relatorio_extrato")
      .update({ etapa_nome: etapa })
      .eq("material_id", id);
    return data[0];
  },

  updateMateriaisEtapaInIds: async (ids, etapaNome) => {
    const lista = (Array.isArray(ids) ? ids : []).filter((id) => id != null);
    if (!lista.length) return [];
    const etapa = etapaNome ? String(etapaNome).trim() : null;
    const { data, error } = await supabase
      .from("relatorio_materiais")
      .update({ etapa_nome: etapa })
      .in("id", lista)
      .select();
    if (error) throw error;
    await supabase
      .from("relatorio_extrato")
      .update({ etapa_nome: etapa })
      .in("material_id", lista);
    return data || [];
  },

  updateMaoDeObraEtapa: async (id, etapaNome) => {
    const etapa = etapaNome ? String(etapaNome).trim() : null;
    const { data, error } = await supabase
      .from("relatorio_mao_de_obra")
      .update({ etapa_nome: etapa })
      .eq("id", id)
      .select();
    if (error) throw error;
    await supabase
      .from("relatorio_extrato")
      .update({ etapa_nome: etapa })
      .eq("mao_de_obra_id", id);
    return data[0];
  },

  updateMaoDeObraEtapaInIds: async (ids, etapaNome) => {
    const lista = (Array.isArray(ids) ? ids : []).filter((id) => id != null);
    if (!lista.length) return [];
    const etapa = etapaNome ? String(etapaNome).trim() : null;
    const { data, error } = await supabase
      .from("relatorio_mao_de_obra")
      .update({ etapa_nome: etapa })
      .in("id", lista)
      .select();
    if (error) throw error;
    await supabase
      .from("relatorio_extrato")
      .update({ etapa_nome: etapa })
      .in("mao_de_obra_id", lista);
    return data || [];
  },

  updateLocacaoEtapa: async (id, etapaNome) => {
    const etapa = etapaNome ? String(etapaNome).trim() : null;
    const { data, error } = await supabase
      .from("relatorio_locacoes")
      .update({ etapa_nome: etapa })
      .eq("id", id)
      .select();
    if (error) throw error;
    await supabase
      .from("relatorio_extrato")
      .update({ etapa_nome: etapa })
      .eq("locacao_id", id);
    return data[0];
  },

  updateLocacoesEtapaInIds: async (ids, etapaNome) => {
    const lista = (Array.isArray(ids) ? ids : []).filter((id) => id != null);
    if (!lista.length) return [];
    const etapa = etapaNome ? String(etapaNome).trim() : null;
    const { data, error } = await supabase
      .from("relatorio_locacoes")
      .update({ etapa_nome: etapa })
      .in("id", lista)
      .select();
    if (error) throw error;
    await supabase
      .from("relatorio_extrato")
      .update({ etapa_nome: etapa })
      .in("locacao_id", lista);
    return data || [];
  },

  updateValorRelatorioExtrato: async (id, novoValor) => {
    const { data, error } = await supabase
      .from("relatorio_extrato")
      .update({ valor: novoValor })
      .eq("id", id)
      .select();
    if (error) throw error;
    return data[0];
  },

  updateExtratoStatusFinanceiro: async (id, novoStatus) => {
    const statusPago = (novoStatus || "").toLowerCase().trim() === "pago";
    const updatePayload = { status_financeiro: novoStatus };
    if (statusPago) {
      updatePayload.validacao = 0;
    }
    const { data, error } = await supabase
      .from("relatorio_extrato")
      .update(updatePayload)
      .eq("id", id)
      .select();
    if (error) throw error;

    const extratoAtualizado = data[0];
    return extratoAtualizado;
  },

  updateExtratoValidacao: async (id, status) => {
    const { error } = await supabase
      .from("relatorio_extrato")
      .update({ validacao: status })
      .eq("id", id);
    if (error) throw error;
  },

  updateExtratoValidacaoAll: async (obraId, status) => {
    const { error } = await supabase
      .from("relatorio_extrato")
      .update({ validacao: status })
      .eq("obra_id", obraId);
    if (error) throw error;
  },

  updateExtratoValidacaoInIds: async (ids, status) => {
    if (!ids?.length) return;
    const { error } = await supabase
      .from("relatorio_extrato")
      .update({ validacao: status })
      .in("id", ids);
    if (error) throw error;
  },

  updateExtratoStatusFinanceiroInIds: async (ids, novoStatus) => {
    if (!ids?.length) return [];
    const statusPago = (novoStatus || "").toLowerCase().trim() === "pago";
    const updatePayload = { status_financeiro: novoStatus };
    if (statusPago) {
      updatePayload.validacao = 0;
    }
    const { data, error } = await supabase
      .from("relatorio_extrato")
      .update(updatePayload)
      .in("id", ids)
      .select();
    if (error) throw error;
    return data || [];
  },

  getLotesPagamento: async (obraId) => {
    const { data, error } = await supabase
      .from("obra_lotes_pagamento")
      .select("*, itens:obra_lote_itens(*)")
      .eq("obra_id", obraId)
      .order("numero", { ascending: false });
    if (error) throw error;
    return data || [];
  },

  getLotesResumo: async (obraId) => {
    const lotes = await api.getLotesPagamento(obraId);
    const abertos = lotes.filter(
      (l) => l.status === "pendente" || l.status === "parcial",
    );
    const total = abertos.reduce(
      (acc, l) => acc + (parseFloat(l.total) || 0),
      0,
    );
    return { quantidade: abertos.length, total, lotes: abertos };
  },

  getLotesResumoMultiplasObras: async (obraIds) => {
    if (!obraIds?.length) return {};
    const { data, error } = await supabase
      .from("obra_lotes_pagamento")
      .select("id, obra_id, numero, total, status, data_criacao")
      .in("obra_id", obraIds)
      .in("status", ["pendente", "parcial"])
      .order("numero", { ascending: false });
    if (error) throw error;

    const porObra = {};
    (data || []).forEach((lote) => {
      const key = lote.obra_id;
      if (!porObra[key]) {
        porObra[key] = { quantidade: 0, total: 0, lotes: [] };
      }
      porObra[key].quantidade += 1;
      porObra[key].total += parseFloat(lote.total) || 0;
      porObra[key].lotes.push(lote);
    });
    return porObra;
  },

  recalcularStatusLote: async (loteId) => {
    return api.sincronizarLote(loteId);
  },

  sincronizarLote: async (loteId) => {
    const { data: lote, error: errLote } = await supabase
      .from("obra_lotes_pagamento")
      .select("*, itens:obra_lote_itens(*)")
      .eq("id", loteId)
      .single();
    if (errLote) throw errLote;

    if (!lote.itens?.length) {
      const { error: errDel } = await supabase
        .from("obra_lotes_pagamento")
        .delete()
        .eq("id", loteId);
      if (errDel) throw errDel;
      return null;
    }

    const total = lote.itens.reduce(
      (acc, item) => acc + (parseFloat(item.valor) || 0),
      0,
    );
    const extratoIds = lote.itens.map((i) => i.extrato_id);
    const { data: extratos, error: errExt } = await supabase
      .from("relatorio_extrato")
      .select("id, status_financeiro")
      .in("id", extratoIds);
    if (errExt) throw errExt;

    const status = calcularStatusLotePorExtratos(extratos);
    const { data: updated, error: errUp } = await supabase
      .from("obra_lotes_pagamento")
      .update({
        total,
        status,
        updated_at: new Date().toISOString(),
      })
      .eq("id", loteId)
      .select("*, itens:obra_lote_itens(*)")
      .single();
    if (errUp) throw errUp;
    return updated;
  },

  removerItemDoLote: async (loteItemId) => {
    const { data: item, error: errItem } = await supabase
      .from("obra_lote_itens")
      .select("id, lote_id, lote:obra_lotes_pagamento(id, status, numero)")
      .eq("id", loteItemId)
      .single();
    if (errItem) throw errItem;

    if (item.lote?.status === "pago") {
      throw new Error(
        "Reabra o lote antes de remover itens de um lote já pago.",
      );
    }

    const loteId = item.lote_id;
    const { error: errDel } = await supabase
      .from("obra_lote_itens")
      .delete()
      .eq("id", loteItemId);
    if (errDel) throw errDel;

    return api.sincronizarLote(loteId);
  },

  createLotePagamento: async (obraId, extratoIds) => {
    if (!obraId || !extratoIds?.length) {
      throw new Error("Selecione ao menos um item para o lote.");
    }

    const idsUnicos = [...new Set(extratoIds)];

    const { data: extratos, error: errExt } = await supabase
      .from("relatorio_extrato")
      .select("id, obra_id, valor, status_financeiro")
      .in("id", idsUnicos)
      .eq("obra_id", obraId);
    if (errExt) throw errExt;
    if (!extratos?.length) {
      throw new Error("Itens do extrato não encontrados.");
    }
    if (extratos.length !== idsUnicos.length) {
      throw new Error("Alguns itens selecionados não pertencem a esta obra.");
    }

    for (const e of extratos) {
      if (isExtratoFinanceiroPago(e.status_financeiro)) {
        throw new Error("Não é possível incluir itens já pagos no lote.");
      }
    }

    const { data: itensEmLote, error: errConf } = await supabase
      .from("obra_lote_itens")
      .select("extrato_id, lote:obra_lotes_pagamento!inner(id, status)")
      .in("extrato_id", idsUnicos);
    if (errConf) throw errConf;

    const conflito = (itensEmLote || []).find((row) =>
      ["pendente", "parcial"].includes(row.lote?.status),
    );
    if (conflito) {
      throw new Error("Um ou mais itens já estão em outro lote aberto.");
    }

    const { data: ultimos, error: errNum } = await supabase
      .from("obra_lotes_pagamento")
      .select("numero")
      .eq("obra_id", obraId)
      .order("numero", { ascending: false })
      .limit(1);
    if (errNum) throw errNum;

    const numero = (ultimos?.[0]?.numero || 0) + 1;
    const total = extratos.reduce(
      (acc, e) => acc + (parseFloat(e.valor) || 0),
      0,
    );

    const {
      data: { user },
    } = await supabase.auth.getUser();

    const { data: lote, error: errLote } = await supabase
      .from("obra_lotes_pagamento")
      .insert({
        obra_id: obraId,
        numero,
        total,
        status: "pendente",
        criado_por: user?.id || null,
      })
      .select()
      .single();
    if (errLote) throw errLote;

    const itensPayload = extratos.map((e) => ({
      lote_id: lote.id,
      extrato_id: e.id,
      valor: parseFloat(e.valor) || 0,
    }));

    const { data: itens, error: errItens } = await supabase
      .from("obra_lote_itens")
      .insert(itensPayload)
      .select();
    if (errItens) throw errItens;

    return { ...lote, itens: itens || [] };
  },

  marcarLoteComoPago: async (loteId) => {
    const { data: lote, error: errLote } = await supabase
      .from("obra_lotes_pagamento")
      .select("*, itens:obra_lote_itens(extrato_id)")
      .eq("id", loteId)
      .single();
    if (errLote) throw errLote;

    const extratoIds = (lote.itens || []).map((i) => i.extrato_id);
    if (!extratoIds.length) {
      throw new Error("Lote sem itens.");
    }

    // Debita o caixa antes de marcar como pago (idempotente por lote)
    const { error: errSaida } = await supabase.rpc(
      "registrar_saida_pagamento_lote",
      { p_lote_id: loteId },
    );
    if (errSaida) throw errSaida;

    await api.updateExtratoStatusFinanceiroInIds(extratoIds, "Pago");

    const { data: updated, error } = await supabase
      .from("obra_lotes_pagamento")
      .update({ status: "pago", updated_at: new Date().toISOString() })
      .eq("id", loteId)
      .select("*, itens:obra_lote_itens(*)")
      .single();
    if (error) throw error;
    return updated;
  },

  reabrirLote: async (loteId) => {
    const { data: lote, error: errLote } = await supabase
      .from("obra_lotes_pagamento")
      .select("*, itens:obra_lote_itens(extrato_id)")
      .eq("id", loteId)
      .single();
    if (errLote) throw errLote;

    const { error: errEstorno } = await supabase.rpc(
      "estornar_saida_pagamento_lote",
      { p_lote_id: loteId },
    );
    if (errEstorno) throw errEstorno;

    const extratoIds = (lote.itens || []).map((i) => i.extrato_id);
    if (extratoIds.length) {
      await api.updateExtratoStatusFinanceiroInIds(
        extratoIds,
        "Aguardando pagamento",
      );
    }

    return api.sincronizarLote(loteId);
  },

  uploadFotoUsuario: async (userId, file) => {
    if (!userId || !file) throw new Error("Usuário e arquivo são obrigatórios.");
    const { data: sessionData } = await supabase.auth.getSession();
    const token = sessionData?.session?.access_token;
    if (!token) throw new Error("Sessão expirada. Faça login novamente.");

    const supabaseUrl = (import.meta.env.VITE_SUPABASE_URL || "").trim();
    const anonKey = (import.meta.env.VITE_SUPABASE_ANON_KEY || "").trim();
    const formData = new FormData();
    formData.append("userId", String(userId));
    formData.append("file", file);

    const res = await fetch(`${supabaseUrl}/functions/v1/upload-foto-usuario`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: anonKey,
      },
      body: formData,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(json.erro || "Falha ao enviar foto de perfil.");
    }
    return { fotoUrl: json.fotoUrl };
  },

  updateMaterialDataVencimento: async (id, dataVencimento) => {
    const { data, error } = await supabase
      .from("relatorio_materiais")
      .update({ data_vencimento: dataVencimento ?? null })
      .eq("id", id)
      .select("*");
    if (error) throw error;
    const materialAtualizado = data[0];
    if (materialAtualizado?.fornecedor_id) {
      await upsertContaPagarFromMaterial(materialAtualizado);
    }
    return materialAtualizado;
  },

  updateMaterialDataSolicitacao: async (id, dataSolicitacao) => {
    if (!dataSolicitacao) {
      throw new Error("Data de lançamento inválida.");
    }
    const { data, error } = await supabase
      .from("relatorio_materiais")
      .update({ data_solicitacao: dataSolicitacao })
      .eq("id", id)
      .select();
    if (error) throw error;
    const materialAtualizado = data[0];

    if (materialAtualizado) {
      await supabase
        .from("relatorio_extrato")
        .update({ data: dataSolicitacao })
        .eq("material_id", id);
    }
    return materialAtualizado;
  },

  addMaoDeObra: async (dados) => {
    const saldoInicial = (dados.valor_orcado || 0) - (dados.valor_pago || 0);
    const { data, error } = await supabase
      .from("relatorio_mao_de_obra")
      .insert([
        {
          obra_id: dados.obra_id,
          tipo: dados.tipo,
          profissional: dados.profissional,
          prestador_id: dados.prestador_id ?? null,
          classe_id: dados.classe_id ?? null,
          data_solicitacao: dados.data_solicitacao,
          valor_cobrado: dados.valor_cobrado,
          valor_orcado: dados.valor_orcado,
          valor_pago: dados.valor_pago,
          saldo: saldoInicial,
          validacao: 0,
          etapa_nome: dados.etapa_nome || null,
        },
      ])
      .select();
      if (error) throw error;
      const lancamento = data[0];
      await upsertContaPagarFromMaoDeObra(lancamento);
      return lancamento;
  },

  updateMaoDeObraFinanceiro: async (id, dadosFinanceiros) => {
    const orc = parseFloat(dadosFinanceiros.valor_orcado) || 0;
    const pago = parseFloat(dadosFinanceiros.valor_pago) || 0;
    const cobrado = parseFloat(dadosFinanceiros.valor_cobrado) || 0;
    const novoSaldo = orc - pago;
    const { data, error } = await supabase
      .from("relatorio_mao_de_obra")
      .update({
        valor_orcado: orc,
        valor_pago: pago,
        valor_cobrado: cobrado,
        saldo: novoSaldo,
      })
      .eq("id", id)
      .select();
    if (error) throw error;
    const lancamento = data[0];
    await upsertContaPagarFromMaoDeObra(lancamento);
    return lancamento;
  },

  updateMaoDeObraPrestador: async (id, dadosPrestador) => {
    const payload = {
      profissional: dadosPrestador.profissional,
      prestador_id: dadosPrestador.prestador_id ?? null,
      classe_id: dadosPrestador.classe_id ?? null,
    };
    const { data, error } = await supabase
      .from("relatorio_mao_de_obra")
      .update(payload)
      .eq("id", id)
      .select();
    if (error) throw error;
    const lancamento = data[0];
    await upsertContaPagarFromMaoDeObra(lancamento);
    return lancamento;
  },

  validarMaoDeObra: async (id, dadosOriginais) => {
    const { error } = await supabase
      .from("relatorio_mao_de_obra")
      .update({ validacao: 1 })
      .eq("id", id);
    if (error) throw error;

    const valorParaExtrato =
      dadosOriginais.valor_pago > 0
        ? dadosOriginais.valor_pago
        : dadosOriginais.valor_cobrado;
    const { error: errorExtrato } = await supabase
      .from("relatorio_extrato")
      .insert([
        {
          obra_id: dadosOriginais.obra_id,
          mao_de_obra_id: id,
          descricao: `${dadosOriginais.tipo} - ${dadosOriginais.profissional}`,
          tipo: "Mão de Obra",
          quantidade: "1",
          data: dadosOriginais.data_solicitacao || new Date(),
          valor: valorParaExtrato,
          validacao: 0,
          status_financeiro: "Aguardando pagamento",
          etapa_nome: dadosOriginais.etapa_nome || null,
        },
      ]);
    if (errorExtrato) throw errorExtrato;
    return true;
  },

  getFornecedoresSimples: async () => {
    const { data, error } = await supabase
      .from("fornecedores")
      .select("id, nome")
      .eq("ativo", true)
      .order("nome", { ascending: true });
    if (error) throw error;
    return data;
  },

  getFornecedores: async () => {
    const { data, error } = await supabase
      .from("fornecedores")
      .select(
        `
        *,
        contas_pagar_fornecedor (
          valor,
          status_pagamento,
          data_vencimento
        )
      `,
      )
      .order("nome", { ascending: true });
    if (error) throw error;
    return (data || []).map((f) => ({
      ...f,
      relatorio_materiais: (f.contas_pagar_fornecedor || []).map((c) => ({
        valor: c.valor,
        status_financeiro: c.status_pagamento,
        status_pagamento: c.status_pagamento,
        data_vencimento: c.data_vencimento,
      })),
    }));
  },

  getFornecedorById: async (id) => {
    const { data, error } = await supabase
      .from("fornecedores")
      .select(
        `
        *,
        contas_pagar_fornecedor (
          id, material_id, descricao, valor, status_pagamento, data_vencimento, data_pagamento, obra_id,
          obras ( cliente, local )
        )
      `,
      )
      .eq("id", id)
      .single();
    if (error) throw error;
    return {
      ...data,
      relatorio_materiais: (data.contas_pagar_fornecedor || []).map((c) => ({
        id: c.id,
        conta_pagar_id: c.id,
        material_id: c.material_id,
        material: c.descricao,
        valor: c.valor,
        status_financeiro: c.status_pagamento,
        status_pagamento: c.status_pagamento,
        status: null,
        data_solicitacao: null,
        data_vencimento: c.data_vencimento,
        data_pagamento: c.data_pagamento,
        obra_id: c.obra_id,
        obras: c.obras,
      })),
    };
  },

  createFornecedor: async (novoFornecedor) => {
    const dadosLimpos = Object.fromEntries(
      Object.entries(novoFornecedor ?? {}).filter(([k]) => k !== "id"),
    );
    const cnpj = normalizeCnpjNif(dadosLimpos.cnpj);
    if (cnpj) {
      const { data: existentes, error: errLista } = await supabase
        .from("fornecedores")
        .select("cnpj");
      if (errLista) throw errLista;
      const duplicado = (existentes ?? []).some(
        (row) => normalizeCnpjNif(row.cnpj) === cnpj,
      );
      if (duplicado) {
        const e = new Error(
          'duplicate key value violates unique constraint "fornecedores_cnpj_key"',
        );
        e.code = "23505";
        throw e;
      }
    }
    const row = { id: globalThis.crypto.randomUUID(), ...dadosLimpos, cnpj };
    const { data, error } = await supabase
      .from("fornecedores")
      .insert([row])
      .select();
    if (error) throw error;
    return data[0];
  },

  updateFornecedor: async (id, dadosAtualizados) => {
    const dadosLimpos = omitUndefined({ ...(dadosAtualizados ?? {}) });
    delete dadosLimpos.id;

    if (Object.prototype.hasOwnProperty.call(dadosLimpos, "cnpj")) {
      const cnpj = normalizeCnpjNif(dadosLimpos.cnpj);
      dadosLimpos.cnpj = cnpj;
      if (cnpj) {
        const { data: existentes, error: errLista } = await supabase
          .from("fornecedores")
          .select("id, cnpj");
        if (errLista) throw errLista;
        const duplicado = (existentes ?? []).some(
          (row) =>
            String(row.id) !== String(id) &&
            normalizeCnpjNif(row.cnpj) === cnpj,
        );
        if (duplicado) {
          const e = new Error(
            'duplicate key value violates unique constraint "fornecedores_cnpj_key"',
          );
          e.code = "23505";
          throw e;
        }
      }
    }

    const { data, error } = await supabase
      .from("fornecedores")
      .update(dadosLimpos)
      .eq("id", id)
      .select();
    if (error) throw error;
    return data[0];
  },

  getClassesPrestadores: async () => {
    const { data, error } = await supabase
      .from("classes_prestadores")
      .select("*")
      .order("nome", { ascending: true });
    if (error) throw error;
    return data;
  },

  getClassePrestadorById: async (id) => {
    const { data, error } = await supabase
      .from("classes_prestadores")
      .select("*")
      .eq("id", id)
      .single();
    if (error) throw error;
    return data;
  },

  createClassePrestador: async (novaClasse) => {
    const { data, error } = await supabase
      .from("classes_prestadores")
      .insert([{ nome: novaClasse.nome }])
      .select();
    if (error) throw error;
    return data[0];
  },

  updateClassePrestador: async (id, dadosAtualizados) => {
    const { data, error } = await supabase
      .from("classes_prestadores")
      .update(dadosAtualizados)
      .eq("id", id)
      .select();
    if (error) throw error;
    return data[0];
  },

  deleteClassePrestador: async (id) => {
    const { error: linkError } = await supabase
      .from("prestadores_classes")
      .delete()
      .eq("classe_id", id);
    if (linkError) throw linkError;

    const { error } = await supabase
      .from("classes_prestadores")
      .delete()
      .eq("id", id);
    if (error) throw error;
  },

  getPrestadoresSimples: async () => {
    const { data, error } = await supabase
      .from("prestadores")
      .select("id, nome")
      .eq("ativo", true)
      .order("nome", { ascending: true });
    if (error) throw error;
    return data;
  },

  getPrestadoresByClasse: async (classeId) => {
    if (!classeId) return [];
    const { data, error } = await supabase
      .from("prestadores")
      .select("id, nome, cnpj_cpf, ativo, prestadores_classes!inner(classe_id)")
      .eq("ativo", true)
      .eq("prestadores_classes.classe_id", classeId)
      .order("nome", { ascending: true });
    if (error) throw error;
    return data;
  },

  getPrestadores: async () => {
    const { data, error } = await supabase
      .from("prestadores")
      .select(
        `
        *,
        prestadores_classes(
          classe_id,
          classes_prestadores(id, nome)
        )
      `,
      )
      .order("nome", { ascending: true });
    if (error) throw error;

    let lancamentosMdo = [];
    try {
      const { data: dataMdo, error: errMdo } = await supabase
        .from("relatorio_mao_de_obra")
        .select(
          "id, prestador_id, valor_orcado, valor_cobrado, valor_pago",
        )
        .not("prestador_id", "is", null);
      if (errMdo) throw errMdo;
      lancamentosMdo = dataMdo || [];
    } catch (errorMdo) {
      if (
        errorMdo?.code !== "42703" &&
        !String(errorMdo?.message || "").includes("prestador_id")
      ) {
        throw errorMdo;
      }
    }

    const mapaExtratos = await mapaExtratosPorMaoDeObraId(
      lancamentosMdo.map((item) => item.id),
    );

    const mapaResumo = new Map();
    lancamentosMdo.forEach((item) => {
      const chave = Number(item.prestador_id);
      if (!mapaResumo.has(chave)) {
        mapaResumo.set(chave, {
          contratado: 0,
          pago: 0,
          pendente: 0,
          quantidade: 0,
        });
      }
      const atual = mapaResumo.get(chave);
      const valorOrcado =
        parseFloat(item.valor_orcado) || parseFloat(item.valor_cobrado) || 0;
      const valorExibicao =
        valorOrcado > 0 ? valorOrcado : parseFloat(item.valor_pago) || 0;
      const pagoNoExtrato = mdoPagoNoExtrato(
        mapaExtratos.get(String(item.id)),
      );
      atual.contratado += valorExibicao;
      if (pagoNoExtrato) {
        atual.pago += valorExibicao;
      } else {
        atual.pendente += valorExibicao;
      }
      atual.quantidade += 1;
    });

    return (data || []).map((prestador) => ({
      ...prestador,
      resumo_mdo: mapaResumo.get(Number(prestador.id)) || {
        contratado: 0,
        pago: 0,
        pendente: 0,
        quantidade: 0,
      },
    }));
  },

  getPrestadorById: async (id) => {
    const { data, error } = await supabase
      .from("prestadores")
      .select(
        `
        *,
        prestadores_classes(
          classe_id,
          classes_prestadores(id, nome)
        )
      `,
      )
      .eq("id", id)
      .single();
    if (error) throw error;
    return data;
  },

  createPrestador: async (novoPrestador) => {
    const { id: _ignoreId, classe_ids = [], ...dadosPrestador } = novoPrestador;
    const { data, error } = await supabase
      .from("prestadores")
      .insert([dadosPrestador])
      .select();
    if (error) throw error;

    const prestadorCriado = data[0];
    if (classe_ids.length > 0) {
      await api.setClassesDoPrestador(prestadorCriado.id, classe_ids);
    }

    return api.getPrestadorById(prestadorCriado.id);
  },

  updatePrestador: async (id, dadosAtualizados) => {
    const { classe_ids, ...dadosPrestador } = dadosAtualizados;

    if (Object.keys(dadosPrestador).length > 0) {
      const { error } = await supabase
        .from("prestadores")
        .update(dadosPrestador)
        .eq("id", id);
      if (error) throw error;
    }

    if (Array.isArray(classe_ids)) {
      await api.setClassesDoPrestador(id, classe_ids);
    }

    return api.getPrestadorById(id);
  },

  deletePrestador: async (id) => {
    const { error } = await supabase
      .from("prestadores")
      .update({ ativo: false })
      .eq("id", id);
    if (error) throw error;
  },

  setClassesDoPrestador: async (prestadorId, classeIds) => {
    const idsUnicos = [
      ...new Set((classeIds || []).map((id) => Number(id))),
    ].filter((id) => !Number.isNaN(id));

    const { error: deleteError } = await supabase
      .from("prestadores_classes")
      .delete()
      .eq("prestador_id", prestadorId);
    if (deleteError) throw deleteError;

    if (idsUnicos.length === 0) return [];

    const payload = idsUnicos.map((classeId) => ({
      prestador_id: Number(prestadorId),
      classe_id: classeId,
    }));

    const { data, error } = await supabase
      .from("prestadores_classes")
      .insert(payload)
      .select();
    if (error) throw error;
    return data;
  },

  addClasseAoPrestador: async (prestadorId, classeId) => {
    const payload = {
      prestador_id: Number(prestadorId),
      classe_id: Number(classeId),
    };
    const { data, error } = await supabase
      .from("prestadores_classes")
      .upsert([payload], { onConflict: "prestador_id,classe_id" })
      .select();
    if (error) throw error;
    return data[0];
  },

  removeClasseDoPrestador: async (prestadorId, classeId) => {
    const { error } = await supabase
      .from("prestadores_classes")
      .delete()
      .eq("prestador_id", prestadorId)
      .eq("classe_id", classeId);
    if (error) throw error;
  },

  uploadFotoPrestador: async (prestadorId, file) => {
    try {
      const fileExt = file.name.split(".").pop();
      const fileName = `prestador_${prestadorId}_${Math.random()}.${fileExt}`;
      const filePath = `prestadores/${fileName}`;

      const { error: uploadError } = await supabase.storage
        .from("fotos_clientes")
        .upload(filePath, file);
      if (uploadError) throw new Error("Falha ao subir imagem para o Storage");

      const { data: publicUrlData } = supabase.storage
        .from("fotos_clientes")
        .getPublicUrl(filePath);
      const fotoUrl = publicUrlData.publicUrl;

      const { error: updateError } = await supabase
        .from("prestadores")
        .update({ foto: fotoUrl })
        .eq("id", prestadorId);
      if (updateError) throw updateError;

      return { fotoUrl };
    } catch (error) {
      console.error("Erro completo no uploadFotoPrestador:", error);
      throw error;
    }
  },

  getAgendaPrestador: async (prestadorId, dataInicio, dataFim) => {
    if (prestadorId == null || !dataInicio || !dataFim) return [];
    const { data, error } = await supabase
      .from("prestador_agenda")
      .select(
        `
        id,
        prestador_id,
        obra_id,
        data,
        hora_inicio,
        hora_fim,
        created_at,
        updated_at,
        obras ( id, cliente, local )
      `,
      )
      .eq("prestador_id", prestadorId)
      .gte("data", dataInicio)
      .lte("data", dataFim)
      .order("data", { ascending: true })
      .order("hora_inicio", { ascending: true });
    if (error) throw error;
    return (data || []).map((row) => ({
      ...row,
      hora_inicio: String(row.hora_inicio || "").slice(0, 5),
      hora_fim: String(row.hora_fim || "").slice(0, 5),
    }));
  },

  createAgendaPrestador: async (payload) => {
    const { data, error } = await supabase
      .from("prestador_agenda")
      .insert([
        {
          prestador_id: payload.prestador_id,
          obra_id: payload.obra_id,
          data: payload.data,
          hora_inicio: payload.hora_inicio,
          hora_fim: payload.hora_fim,
        },
      ])
      .select(
        `
        id,
        prestador_id,
        obra_id,
        data,
        hora_inicio,
        hora_fim,
        created_at,
        updated_at,
        obras ( id, cliente, local )
      `,
      )
      .single();
    if (error) throw error;
    return {
      ...data,
      hora_inicio: String(data.hora_inicio || "").slice(0, 5),
      hora_fim: String(data.hora_fim || "").slice(0, 5),
    };
  },

  updateAgendaPrestador: async (id, payload) => {
    const updatePayload = {};
    if (payload.obra_id != null) updatePayload.obra_id = payload.obra_id;
    if (payload.data != null) updatePayload.data = payload.data;
    if (payload.hora_inicio != null) {
      updatePayload.hora_inicio = payload.hora_inicio;
    }
    if (payload.hora_fim != null) updatePayload.hora_fim = payload.hora_fim;

    const { data, error } = await supabase
      .from("prestador_agenda")
      .update(updatePayload)
      .eq("id", id)
      .select(
        `
        id,
        prestador_id,
        obra_id,
        data,
        hora_inicio,
        hora_fim,
        created_at,
        updated_at,
        obras ( id, cliente, local )
      `,
      )
      .single();
    if (error) throw error;
    return {
      ...data,
      hora_inicio: String(data.hora_inicio || "").slice(0, 5),
      hora_fim: String(data.hora_fim || "").slice(0, 5),
    };
  },

  deleteAgendaPrestador: async (id) => {
    const { error } = await supabase
      .from("prestador_agenda")
      .delete()
      .eq("id", id);
    if (error) throw error;
    return true;
  },

  getLancamentosFinanceirosPrestador: async (prestadorId) => {
    const { data, error } = await supabase
      .from("relatorio_mao_de_obra")
      .select(
        `
        id,
        obra_id,
        tipo,
        profissional,
        valor_orcado,
        valor_cobrado,
        valor_pago,
        saldo,
        data_solicitacao,
        validacao,
        classe_id,
        obras ( cliente, local ),
        prestadores ( chave_pix )
      `,
      )
      .eq("prestador_id", prestadorId)
      .order("data_solicitacao", { ascending: false });
    if (error) {
      if (
        error.code === "42703" ||
        String(error.message).includes("prestador_id")
      ) {
        return [];
      }
      throw error;
    }

    const mapaExtratos = await mapaExtratosPorMaoDeObraId(
      (data || []).map((item) => item.id),
    );

    const mapearItem = (item, mapaClasses) => {
      const valorOrcado =
        parseFloat(item.valor_orcado) || parseFloat(item.valor_cobrado) || 0;
      const valorPago = parseFloat(item.valor_pago) || 0;
      const valorExibicao = valorOrcado > 0 ? valorOrcado : valorPago;
      const pagoExtrato = mdoPagoNoExtrato(
        mapaExtratos.get(String(item.id)),
      );
      return {
        ...item,
        descricao: `${item.tipo || "Serviço"} - ${item.profissional || "Prestador"}`,
        valor: valorExibicao,
        data: item.data_solicitacao,
        obra_nome: item.obras?.cliente || "Obra Desconhecida",
        classe_nome: item.classe_id
          ? mapaClasses?.get(item.classe_id) || "Sem classe"
          : "Sem classe",
        status_financeiro: pagoExtrato ? "Pago" : "Aguardando pagamento",
        pago_extrato: pagoExtrato,
      };
    };

    const classeIds = [
      ...new Set((data || []).map((i) => i.classe_id).filter(Boolean)),
    ];
    if (classeIds.length === 0) {
      return (data || []).map((item) => mapearItem(item, null));
    }

    const { data: classesData, error: classeError } = await supabase
      .from("classes_prestadores")
      .select("id, nome")
      .in("id", classeIds);
    if (classeError) throw classeError;

    const mapaClasses = new Map((classesData || []).map((c) => [c.id, c.nome]));
    return (data || []).map((item) => mapearItem(item, mapaClasses));
  },

  uploadFotoFornecedor: async (fornecedorId, file) => {
    try {
      const fileExt = file.name.split(".").pop();
      const fileName = `fornecedor_${fornecedorId}_${Math.random()}.${fileExt}`;
      const filePath = `fornecedores/${fileName}`;

      const { error: uploadError } = await supabase.storage
        .from("fotos_clientes")
        .upload(filePath, file);
      if (uploadError) throw new Error("Falha ao subir imagem para o Storage");

      const { data: publicUrlData } = supabase.storage
        .from("fotos_clientes")
        .getPublicUrl(filePath);
      const fotoUrl = publicUrlData.publicUrl;

      const { error: updateError } = await supabase
        .from("fornecedores")
        .update({ foto: fotoUrl })
        .eq("id", fornecedorId);
      if (updateError) throw updateError;

      return { fotoUrl };
    } catch (error) {
      console.error("Erro completo no uploadFotoFornecedor:", error);
      throw error;
    }
  },

  getAgenda: async (escritorioId, inicioIso, fimIso) => {
    if (!escritorioId) return [];
    const selectComVinculo =
      "id, escritorio_id, titulo, tipo, data_hora, descricao, cliente_id, status, grupo_recorrencia_id, reserva_sala_id, cliente:clientes(id, nome)";
    const selectSemVinculo =
      "id, escritorio_id, titulo, tipo, data_hora, descricao, cliente_id, status, grupo_recorrencia_id, cliente:clientes(id, nome)";

    const run = async (selectCols) => {
      let query = supabase
        .from("agenda")
        .select(selectCols)
        .eq("escritorio_id", escritorioId)
        .order("data_hora", { ascending: true });
      if (inicioIso) query = query.gte("data_hora", inicioIso);
      if (fimIso) query = query.lte("data_hora", fimIso);
      return query;
    };

    let { data, error } = await run(selectComVinculo);
    if (error && /reserva_sala_id/i.test(String(error.message || error.details || ""))) {
      ({ data, error } = await run(selectSemVinculo));
    }
    if (error) throw error;
    return Array.isArray(data) ? data : [];
  },

  createCompromisso: async (payload) => {
    if (!payload?.escritorio_id) {
      throw new Error("escritorio_id obrigatório em createCompromisso");
    }
    if (!payload?.titulo || !payload?.data_hora) {
      throw new Error("titulo e data_hora obrigatórios em createCompromisso");
    }
    const row = omitUndefined({
      escritorio_id: payload.escritorio_id,
      titulo: String(payload.titulo).trim(),
      tipo: payload.tipo || "Outro",
      data_hora: payload.data_hora,
      descricao: payload.descricao?.trim() || null,
      cliente_id: payload.cliente_id ?? null,
      status: payload.status || "Agendado",
      grupo_recorrencia_id: payload.grupo_recorrencia_id ?? null,
      reserva_sala_id: payload.reserva_sala_id ?? null,
    });
    let { data, error } = await supabase
      .from("agenda")
      .insert(row)
      .select()
      .single();
    if (
      error &&
      row.reserva_sala_id &&
      /reserva_sala_id/i.test(String(error.message || error.details || ""))
    ) {
      const { reserva_sala_id: _ignored, ...semVinculo } = row;
      ({ data, error } = await supabase
        .from("agenda")
        .insert(semVinculo)
        .select()
        .single());
    }
    if (error) throw error;
    return data;
  },

  createCompromissosLote: async (payloads) => {
    const rows = Array.isArray(payloads)
      ? payloads
          .filter((p) => p?.escritorio_id && p?.titulo && p?.data_hora)
          .map((p) =>
            omitUndefined({
              escritorio_id: p.escritorio_id,
              titulo: String(p.titulo).trim(),
              tipo: p.tipo || "Outro",
              data_hora: p.data_hora,
              descricao: p.descricao?.trim() || null,
              cliente_id: p.cliente_id ?? null,
              status: p.status || "Agendado",
              grupo_recorrencia_id: p.grupo_recorrencia_id ?? null,
              reserva_sala_id: p.reserva_sala_id ?? null,
            }),
          )
      : [];
    if (!rows.length) {
      throw new Error("Nenhum compromisso válido para inserção em lote.");
    }
    const { data, error } = await supabase.from("agenda").insert(rows).select();
    if (error) throw error;
    return Array.isArray(data) ? data : [];
  },

  updateCompromisso: async (id, dados, escritorioId, opcoes = {}) => {
    if (!escritorioId) {
      throw new Error("escritorio_id obrigatório em updateCompromisso");
    }
    const limpo = { ...dados };
    delete limpo.id;
    delete limpo.escritorio_id;
    delete limpo.cliente;
    const cleaned = omitUndefined(limpo);
    const aoConflitoSala = opcoes?.aoConflitoSala;

    const precisaReserva =
      cleaned.status === "Cancelado" ||
      cleaned.data_hora != null ||
      aoConflitoSala === "cancelar_reserva";

    let atual = null;
    if (precisaReserva) {
      const rows = await buscarCompromissosParaRemoverReserva({
        id,
        escritorio_id: escritorioId,
      });
      atual = rows[0] || null;
    }

    const dataHoraMudou =
      Boolean(cleaned.data_hora) &&
      Boolean(atual?.data_hora) &&
      cleaned.data_hora !== atual.data_hora;

    let reservaOriginal = null;
    if (dataHoraMudou || aoConflitoSala === "cancelar_reserva") {
      reservaOriginal = await resolverReservaSalaDoCompromisso(atual);
    }

    let reservaMovida = false;

    if (reservaOriginal && aoConflitoSala === "cancelar_reserva") {
      await removerReservasSalaDosCompromissos(atual);
      cleaned.reserva_sala_id = null;
    } else if (reservaOriginal && dataHoraMudou) {
      const origemMs = new Date(atual.data_hora).getTime();
      const destinoMs = new Date(cleaned.data_hora).getTime();
      const deltaMs = destinoMs - origemMs;
      if (!Number.isNaN(origemMs) && !Number.isNaN(destinoMs) && deltaMs !== 0) {
        const novoInicio = aplicarDeltaIso(reservaOriginal.inicio, deltaMs);
        const novoFim = aplicarDeltaIso(reservaOriginal.fim, deltaMs);
        if (!novoInicio || !novoFim) {
          throw new Error("Não foi possível calcular o novo horário da sala.");
        }

        const conflito = await buscarConflitoReservaSala({
          inicio: novoInicio,
          fim: novoFim,
          excludeId: reservaOriginal.id,
        });
        if (conflito) {
          throw criarErroSalaOcupadaAoMover(conflito);
        }

        await atualizarHorarioReservaSala(reservaOriginal.id, {
          inicio: novoInicio,
          fim: novoFim,
        });
        reservaMovida = true;
      }
    }

    try {
      const { data, error } = await supabase
        .from("agenda")
        .update(cleaned)
        .eq("id", id)
        .eq("escritorio_id", escritorioId)
        .select()
        .single();
      if (error) throw error;

      if (cleaned.status === "Cancelado" && atual?.status !== "Cancelado") {
        try {
          await removerReservasSalaDosCompromissos(atual || data);
        } catch (errReserva) {
          console.error("[updateCompromisso] remover reserva sala:", errReserva);
        }
      }

      return data;
    } catch (errAgenda) {
      if (reservaMovida && reservaOriginal) {
        try {
          await atualizarHorarioReservaSala(reservaOriginal.id, {
            inicio: reservaOriginal.inicio,
            fim: reservaOriginal.fim,
          });
        } catch (rollbackErr) {
          console.error(
            "[updateCompromisso] rollback reserva sala:",
            rollbackErr,
          );
        }
      }
      throw errAgenda;
    }
  },

  deleteCompromisso: async (id, escritorioId) => {
    if (!escritorioId) {
      throw new Error("escritorio_id obrigatório em deleteCompromisso");
    }
    const atuais = await buscarCompromissosParaRemoverReserva({
      id,
      escritorio_id: escritorioId,
    });

    if (atuais.length) {
      try {
        await removerReservasSalaDosCompromissos(atuais);
      } catch (errReserva) {
        console.error("[deleteCompromisso] remover reserva sala:", errReserva);
      }
    }

    const { error } = await supabase
      .from("agenda")
      .delete()
      .eq("id", id)
      .eq("escritorio_id", escritorioId);
    if (error) throw error;
  },

  updateCompromissosFuturos: async (
    grupoRecorrenciaId,
    dataHoraOrigemIso,
    dados,
    escritorioId,
  ) => {
    if (!escritorioId) {
      throw new Error("escritorio_id obrigatório em updateCompromissosFuturos");
    }
    if (!grupoRecorrenciaId || !dataHoraOrigemIso) {
      throw new Error("grupo_recorrencia_id e data_hora são obrigatórios");
    }
    const limpo = { ...dados };
    delete limpo.id;
    delete limpo.escritorio_id;
    delete limpo.cliente;
    const cleaned = omitUndefined(limpo);

    let aCancelar = [];
    if (cleaned.status === "Cancelado") {
      const rows = await buscarCompromissosParaRemoverReserva({
        escritorio_id: escritorioId,
        grupo_recorrencia_id: grupoRecorrenciaId,
        gte_data_hora: dataHoraOrigemIso,
      });
      aCancelar = rows.filter((r) => r.status !== "Cancelado");
    }

    const { data, error } = await supabase
      .from("agenda")
      .update(cleaned)
      .eq("escritorio_id", escritorioId)
      .eq("grupo_recorrencia_id", grupoRecorrenciaId)
      .gte("data_hora", dataHoraOrigemIso)
      .select();
    if (error) throw error;

    if (cleaned.status === "Cancelado" && aCancelar.length) {
      try {
        await removerReservasSalaDosCompromissos(aCancelar);
      } catch (errReserva) {
        console.error(
          "[updateCompromissosFuturos] remover reserva sala:",
          errReserva,
        );
      }
    }

    return Array.isArray(data) ? data : [];
  },

  deleteCompromissosFuturos: async (
    grupoRecorrenciaId,
    dataHoraOrigemIso,
    escritorioId,
  ) => {
    if (!escritorioId) {
      throw new Error("escritorio_id obrigatório em deleteCompromissosFuturos");
    }
    if (!grupoRecorrenciaId || !dataHoraOrigemIso) {
      throw new Error("grupo_recorrencia_id e data_hora são obrigatórios");
    }

    const rows = await buscarCompromissosParaRemoverReserva({
      escritorio_id: escritorioId,
      grupo_recorrencia_id: grupoRecorrenciaId,
      gte_data_hora: dataHoraOrigemIso,
    });

    if (rows.length) {
      try {
        await removerReservasSalaDosCompromissos(rows);
      } catch (errReserva) {
        console.error(
          "[deleteCompromissosFuturos] remover reserva sala:",
          errReserva,
        );
      }
    }

    const { error } = await supabase
      .from("agenda")
      .delete()
      .eq("escritorio_id", escritorioId)
      .eq("grupo_recorrencia_id", grupoRecorrenciaId)
      .gte("data_hora", dataHoraOrigemIso);
    if (error) throw error;
  },

  getClientesSimplesEscritorio: async (escritorioId) => {
    if (!escritorioId) return [];
    const { data, error } = await supabase
      .from("clientes")
      .select("id, nome")
      .eq("escritorio_id", escritorioId)
      .order("nome", { ascending: true });
    if (error) throw error;
    return Array.isArray(data) ? data : [];
  },

  /** Lista simples de todos os clientes (id + nome), ordenada por nome. */
  listClientesSimples: async () => {
    const { data, error } = await supabase
      .from("clientes")
      .select("id, nome")
      .order("nome", { ascending: true });
    if (error) throw error;
    return Array.isArray(data) ? data : [];
  },

  getDiarioObras: async (obraId, limite, offset = 0) => {
    if (!obraId) return { rows: [], hasMore: false };
    const n = Math.max(1, Math.min(Number(limite) || 6, 100));
    const { data, error } = await supabase
      .from("diario_obras")
      .select("*")
      .eq("obra_id", obraId)
      .order("created_at", { ascending: false })
      .range(offset, offset + n);
    if (error) throw error;
    const raw = Array.isArray(data) ? data : [];
    if (raw.length > n) {
      return { rows: raw.slice(0, n), hasMore: true };
    }
    return { rows: raw, hasMore: false };
  },

  /**
   * Histórico da obra. Login do cliente não usa Supabase Auth (sessão anon),
   * então não usamos RPC com auth.uid(); leitura depende de RLS (incl. policy para anon).
   * Segundo argumento (ex.: `{ isClienteView }`) é ignorado — mantido só por compatibilidade.
   */
  getObraHistorico: async (obraId) => {
    const oid = normalizeObraIdForHistorico(obraId);
    if (oid == null) return [];

    const { data, error } = await supabase
      .from("cliente_historico")
      .select(
        "id, obra_id, author_id, author_nome, mensagem, created_at, updated_at",
      )
      .eq("obra_id", oid)
      .order("created_at", { ascending: false });
    if (error) throw error;
    return Array.isArray(data) ? data : [];
  },

  addObraHistorico: async ({ obra_id, author_id, author_nome, mensagem }) => {
    const texto = String(mensagem || "").trim();
    const oid = normalizeObraIdForHistorico(obra_id);
    if (oid == null || !author_id || !author_nome || !texto) {
      throw new Error("Dados obrigatórios para adicionar histórico da obra.");
    }
    const { data, error } = await supabase
      .from("cliente_historico")
      .insert({
        obra_id: oid,
        author_id,
        author_nome: String(author_nome).trim(),
        mensagem: texto,
      })
      .select(
        "id, obra_id, author_id, author_nome, mensagem, created_at, updated_at",
      )
      .single();
    if (error) throw error;
    return data;
  },

  updateClienteHistorico: async (id, mensagem) => {
    const texto = String(mensagem || "").trim();
    if (!id || !texto) {
      throw new Error("id e mensagem são obrigatórios para editar histórico.");
    }
    const { data, error } = await supabase
      .from("cliente_historico")
      .update({ mensagem: texto })
      .eq("id", id)
      .select(
        "id, obra_id, author_id, author_nome, mensagem, created_at, updated_at",
      )
      .single();
    if (error) throw error;
    return data;
  },

  deleteClienteHistorico: async (id) => {
    if (!id) throw new Error("id obrigatório para excluir histórico.");
    const { error } = await supabase
      .from("cliente_historico")
      .delete()
      .eq("id", id);
    if (error) throw error;
  },

  addDiarioObra: async (dados) => {
    const { data, error } = await supabase
      .from("diario_obras")
      .insert(dados)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  updateDiarioObra: async (id, mensagem) => {
    const { data, error } = await supabase
      .from("diario_obras")
      .update({ mensagem })
      .eq("id", id)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  deleteDiarioObra: async (id) => {
    const { error } = await supabase.from("diario_obras").delete().eq("id", id);
    if (error) throw error;
  },

  getObraPedidos: async (obraId) => {
    const oid = normalizeObraIdForHistorico(obraId);
    if (oid == null) return [];
    return buscarPedidosComItens((select) =>
      supabase
        .from("obra_pedidos")
        .select(select)
        .eq("obra_id", oid)
        .order("numero", { ascending: true })
        .order("created_at", { ascending: true }),
    );
  },

  getAllObraPedidos: async () => {
    const pedidos = await buscarPedidosComItens((select) =>
      supabase
        .from("obra_pedidos")
        .select(select)
        .order("numero", { ascending: true })
        .order("created_at", { ascending: true }),
    );
    return enriquecerPedidosComObra(pedidos);
  },

  getObraPedidoById: async (pedidoId) => {
    if (pedidoId == null || pedidoId === "") return null;

    const finalizarPedido = async (pedido) => {
      if (!pedido) return null;
      const [comObra] = await enriquecerPedidosComObra([pedido]);
      return api._enriquecerNumeroPedidoUnico(comObra);
    };

    let { data, error } = await supabase
      .from("obra_pedidos")
      .select(PEDIDO_SELECT_BASE)
      .eq("id", pedidoId)
      .maybeSingle();
    if (error) {
      const fb = await supabase
        .from("obra_pedidos")
        .select(PEDIDO_SELECT_SIMPLES)
        .eq("id", pedidoId)
        .maybeSingle();
      if (fb.error) throw new Error(mensagemErroPedido(fb.error));
      if (!fb.data) return null;
      const [comItens] = await anexarItensAosPedidos([
        normalizarPedido(fb.data),
      ]);
      return finalizarPedido(comItens);
    }
    if (!data) return null;
    return finalizarPedido(normalizarPedido(data));
  },

  _enriquecerNumeroPedidoUnico: async (pedido) => {
    if (!pedido?.obra_id) return pedido;
    const oid = normalizeObraIdForHistorico(pedido.obra_id);
    const { data, error } = await supabase
      .from("obra_pedidos")
      .select("id, obra_id, numero, created_at")
      .eq("obra_id", oid);
    if (error) {
      const [fallback] = enriquecerNumerosPedidos([pedido]);
      return fallback;
    }
    const mesclado = (data || []).map((row) =>
      row.id === pedido.id ? { ...row, ...pedido } : row,
    );
    const enriquecidos = enriquecerNumerosPedidos(mesclado);
    return (
      enriquecidos.find((p) => String(p.id) === String(pedido.id)) || pedido
    );
  },

  addObraPedido: async ({
    obra_id,
    solicitante_id,
    solicitante_nome,
    itens,
  }) => {
    const oid = normalizeObraIdForHistorico(obra_id);
    const lista = Array.isArray(itens) ? itens : [];
    if (oid == null || lista.length === 0) {
      throw new Error(
        "Adicione pelo menos um material antes de lançar o pedido.",
      );
    }
    for (const item of lista) {
      if (!validarItemPedido(item)) {
        throw new Error(
          "Cada material precisa de nome, quantidade, unidade e data de entrega.",
        );
      }
    }
    const numero = await proximoNumeroPedidoObra(oid);
    const payloadPedido = {
      obra_id: oid,
      status: "Pendente",
      solicitante_id: solicitante_id || null,
      solicitante_nome: solicitante_nome
        ? String(solicitante_nome).trim()
        : null,
    };
    if (numero != null) payloadPedido.numero = numero;

    let { data: pedido, error: errPedido } = await supabase
      .from("obra_pedidos")
      .insert(payloadPedido)
      .select("id")
      .single();
    if (
      errPedido &&
      numero != null &&
      /numero|column/i.test(errPedido.message || "")
    ) {
      ({ data: pedido, error: errPedido } = await supabase
        .from("obra_pedidos")
        .insert({
          obra_id: oid,
          status: "Pendente",
          solicitante_id: solicitante_id || null,
          solicitante_nome: solicitante_nome
            ? String(solicitante_nome).trim()
            : null,
        })
        .select("id")
        .single());
    }
    if (errPedido) {
      throw new Error(mensagemErroPedido(errPedido));
    }

    const rows = lista.map((item) => {
      const v = validarItemPedido(item);
      return {
        pedido_id: pedido.id,
        material: v.material,
        quantidade: v.quantidade,
        unidade: v.unidade,
        data_entrega: v.data_entrega,
      };
    });
    const { error: errItens } = await supabase
      .from("obra_pedido_itens")
      .insert(rows);
    if (errItens) {
      await supabase.from("obra_pedidos").delete().eq("id", pedido.id);
      throw new Error(mensagemErroPedido(errItens));
    }
    return api.getObraPedidoById(pedido.id);
  },

  updateObraPedido: async (pedidoId, { itens }) => {
    const atual = await api.getObraPedidoById(pedidoId);
    if (!atual) throw new Error("Pedido não encontrado.");
    const statusNorm = String(atual.status || "")
      .trim()
      .toLowerCase();
    if (statusNorm !== "pendente") {
      throw new Error(
        "Este pedido não pode ser editado porque o status já foi alterado.",
      );
    }
    const lista = Array.isArray(itens) ? itens : [];
    if (lista.length === 0) {
      throw new Error("O pedido precisa de pelo menos um material.");
    }
    for (const item of lista) {
      if (!validarItemPedido(item)) {
        throw new Error(
          "Cada material precisa de nome, quantidade, unidade e data de entrega.",
        );
      }
    }
    const { error: errDel } = await supabase
      .from("obra_pedido_itens")
      .delete()
      .eq("pedido_id", pedidoId);
    if (errDel) throw errDel;

    const rows = lista.map((item) => {
      const v = validarItemPedido(item);
      return {
        pedido_id: pedidoId,
        material: v.material,
        quantidade: v.quantidade,
        unidade: v.unidade,
        data_entrega: v.data_entrega,
      };
    });
    const { error: errIns } = await supabase
      .from("obra_pedido_itens")
      .insert(rows);
    if (errIns) throw errIns;

    const { error: errUpd } = await supabase
      .from("obra_pedidos")
      .update({ updated_at: new Date().toISOString() })
      .eq("id", pedidoId);
    if (errUpd) throw errUpd;

    return api.getObraPedidoById(pedidoId);
  },

  addObraPedidoItem: async (pedidoId, item) => {
    if (pedidoId == null) throw new Error("Pedido inválido.");
    const atual = await api.getObraPedidoById(pedidoId);
    if (!atual) throw new Error("Pedido não encontrado.");

    const v = validarItemPedido(item);
    if (!v) {
      throw new Error(
        "O material precisa de nome, quantidade, unidade e data de entrega.",
      );
    }

    const { error: errIns } = await supabase.from("obra_pedido_itens").insert({
      pedido_id: pedidoId,
      material: v.material,
      quantidade: v.quantidade,
      unidade: v.unidade,
      data_entrega: v.data_entrega,
    });
    if (errIns) throw new Error(mensagemErroPedido(errIns));

    await tocarPedidoAtualizado(pedidoId);
    return api.getObraPedidoById(pedidoId);
  },

  deleteObraPedidoItem: async (itemId) => {
    if (itemId == null) throw new Error("Item inválido.");

    const { data: item, error: errItem } = await supabase
      .from("obra_pedido_itens")
      .select("id, pedido_id, grupo_compra_id, material_relatorio_id")
      .eq("id", itemId)
      .maybeSingle();
    if (errItem) throw new Error(mensagemErroPedido(errItem));
    if (!item) throw new Error("Material não encontrado.");

    if (itemPedidoEstaNoRelatorio(item)) {
      throw new Error(
        "Este material já foi comprado e está no relatório. Não pode ser excluído.",
      );
    }

    const grupoId = item.grupo_compra_id;
    if (grupoId != null) {
      const { data: grupo, error: errGrupo } = await supabase
        .from("obra_pedido_grupos_compra")
        .select("id, status")
        .eq("id", grupoId)
        .maybeSingle();
      if (errGrupo) throw new Error(mensagemErroPedido(errGrupo));
      if (statusGrupoCompraEhComprado(grupo?.status)) {
        throw new Error(
          "Este material já foi comprado na ordem de compra. Não pode ser excluído.",
        );
      }
    }

    const { data: irmaos, error: errCount } = await supabase
      .from("obra_pedido_itens")
      .select("id")
      .eq("pedido_id", item.pedido_id);
    if (errCount) throw new Error(mensagemErroPedido(errCount));
    if ((irmaos || []).length <= 1) {
      throw new Error(
        "Não é possível excluir o último material. Exclua o pedido inteiro.",
      );
    }

    const { error: errDel } = await supabase
      .from("obra_pedido_itens")
      .delete()
      .eq("id", itemId);
    if (errDel) throw new Error(mensagemErroPedido(errDel));

    if (grupoId != null) {
      const { data: restantes, error: errRest } = await supabase
        .from("obra_pedido_itens")
        .select("id")
        .eq("grupo_compra_id", grupoId);
      if (errRest) throw new Error(mensagemErroPedido(errRest));
      if (!(restantes || []).length) {
        const { error: errGrupoDel } = await supabase
          .from("obra_pedido_grupos_compra")
          .delete()
          .eq("id", grupoId);
        if (errGrupoDel) throw new Error(mensagemErroPedido(errGrupoDel));
      }
    }

    await tocarPedidoAtualizado(item.pedido_id);
    return api.getObraPedidoById(item.pedido_id);
  },

  deleteObraPedido: async (pedidoId) => {
    if (pedidoId == null) throw new Error("Pedido inválido.");

    const { data: itens, error: errItens } = await supabase
      .from("obra_pedido_itens")
      .select("id, grupo_compra_id, material_relatorio_id")
      .eq("pedido_id", pedidoId);
    if (errItens) throw new Error(mensagemErroPedido(errItens));

    if ((itens || []).some(itemPedidoEstaNoRelatorio)) {
      throw new Error(
        "Este pedido tem materiais já comprados e não pode ser excluído.",
      );
    }

    const grupoIds = [
      ...new Set(
        (itens || [])
          .map((i) => i.grupo_compra_id)
          .filter((id) => id != null),
      ),
    ];
    if (grupoIds.length) {
      const { data: grupos, error: errGrupos } = await supabase
        .from("obra_pedido_grupos_compra")
        .select("id, status")
        .in("id", grupoIds);
      if (errGrupos) throw new Error(mensagemErroPedido(errGrupos));
      if ((grupos || []).some((g) => statusGrupoCompraEhComprado(g.status))) {
        throw new Error(
          "Este pedido tem materiais já comprados e não pode ser excluído.",
        );
      }
    }

    const { error: errUnlink } = await supabase
      .from("obra_pedido_itens")
      .update({ grupo_compra_id: null })
      .eq("pedido_id", pedidoId);
    if (errUnlink) throw new Error(mensagemErroPedido(errUnlink));

    const { error: errDel } = await supabase
      .from("obra_pedidos")
      .delete()
      .eq("id", pedidoId);
    if (errDel) throw new Error(mensagemErroPedido(errDel));

    return true;
  },

  updateObraPedidoItemGestao: async (itemId, campos = {}) => {
    if (itemId == null) throw new Error("Item inválido.");
    const payload = {};
    if (campos.material !== undefined) {
      payload.material = normalizarNomeMaterial(campos.material);
    }
    if (campos.quantidade !== undefined) {
      const q = Number(campos.quantidade);
      if (!Number.isFinite(q) || q <= 0) {
        throw new Error("Quantidade inválida.");
      }
      payload.quantidade = q;
    }
    if (campos.unidade !== undefined) {
      payload.unidade = String(campos.unidade || "Un.").trim();
    }
    if (campos.data_entrega !== undefined) {
      payload.data_entrega = campos.data_entrega || null;
    }
    if (campos.fornecedor_id !== undefined) {
      payload.fornecedor_id = campos.fornecedor_id || null;
    }
    if (campos.etapa_nome !== undefined) {
      payload.etapa_nome = campos.etapa_nome
        ? String(campos.etapa_nome).trim()
        : null;
    }
    if (campos.data_pagamento !== undefined) {
      payload.data_pagamento = campos.data_pagamento || null;
    }
    if (campos.valor !== undefined) {
      if (campos.valor === "" || campos.valor == null) {
        payload.valor = null;
      } else {
        const v = Number(campos.valor);
        payload.valor = Number.isFinite(v) ? v : null;
      }
    }
    if (campos.valor_unitario !== undefined) {
      if (campos.valor_unitario === "" || campos.valor_unitario == null) {
        payload.valor_unitario = null;
      } else {
        const v = Number(campos.valor_unitario);
        payload.valor_unitario = Number.isFinite(v) ? v : null;
      }
    }
    if (!Object.keys(payload).length) return true;

    let { data, error } = await supabase
      .from("obra_pedido_itens")
      .update(payload)
      .eq("id", itemId)
      .select("id, material_relatorio_id")
      .maybeSingle();
    if (error && payload.valor_unitario !== undefined && erroPorColunaAusente(error, "valor_unitario")) {
      const semUnitario = { ...payload };
      delete semUnitario.valor_unitario;
      if (!Object.keys(semUnitario).length) return true;
      ({ data, error } = await supabase
        .from("obra_pedido_itens")
        .update(semUnitario)
        .eq("id", itemId)
        .select("id, material_relatorio_id")
        .maybeSingle());
    }
    if (error) throw new Error(mensagemErroPedido(error));

    if (
      campos.etapa_nome !== undefined &&
      data?.material_relatorio_id != null
    ) {
      await api.updateMaterialEtapa(data.material_relatorio_id, payload.etapa_nome);
    }
    if (
      campos.valor !== undefined &&
      data?.material_relatorio_id != null
    ) {
      await api.updateMaterialValor(
        data.material_relatorio_id,
        payload.valor ?? 0,
      );
    }
    if (
      campos.data_pagamento !== undefined &&
      data?.material_relatorio_id != null
    ) {
      await api.updateMaterialDataVencimento(
        data.material_relatorio_id,
        payload.data_pagamento,
      );
    }
    return true;
  },

  updateObraPedidoDesconto: async (pedidoId, campos = {}) => {
    if (pedidoId == null) throw new Error("Pedido inválido.");
    const n = Number(campos.desconto_valor);
    const descontoNovo = Number.isFinite(n) && n >= 0 ? n : 0;

    const pedido = await api.getObraPedidoById(pedidoId);
    if (!pedido) throw new Error("Pedido não encontrado.");

    const jaDiluido = marcarDescontoDiluido(pedido);
    const { itens, desconto } = diluirDescontoNosItens(
      pedido.itens || [],
      pedido.desconto_valor,
      descontoNovo,
      { jaDiluido },
    );

    const originais = new Map(
      (pedido.itens || []).map((item) => [String(item.id), item]),
    );
    for (const item of itens) {
      if (item.id == null) continue;
      const anterior = originais.get(String(item.id));
      const valorMudou =
        Number(anterior?.valor) !== Number(item.valor) ||
        Number(anterior?.valor_unitario) !== Number(item.valor_unitario);
      if (!valorMudou) continue;
      await api.updateObraPedidoItemGestao(item.id, {
        valor: item.valor ?? null,
        valor_unitario: item.valor_unitario ?? null,
      });
    }

    const payload = {
      updated_at: new Date().toISOString(),
      desconto_valor: desconto,
      desconto_percentual: desconto > 0 ? 1 : 0,
      desconto_modo: "valor",
    };
    const { error } = await supabase
      .from("obra_pedidos")
      .update(payload)
      .eq("id", pedidoId);
    if (error && erroPorColunaAusente(error, "desconto")) {
      return api.getObraPedidoById(pedidoId);
    }
    if (error) throw new Error(mensagemErroPedido(error));
    return api.getObraPedidoById(pedidoId);
  },

  updateObraPedidoItensGestaoInIds: async (itemIds, campos = {}) => {
    const lista = (Array.isArray(itemIds) ? itemIds : []).filter(
      (id) => id != null,
    );
    if (!lista.length) return [];

    const payload = {};
    if (campos.fornecedor_id !== undefined) {
      payload.fornecedor_id = campos.fornecedor_id || null;
    }
    if (campos.etapa_nome !== undefined) {
      payload.etapa_nome = campos.etapa_nome
        ? String(campos.etapa_nome).trim()
        : null;
    }
    if (!Object.keys(payload).length) return [];

    const { data, error } = await supabase
      .from("obra_pedido_itens")
      .update(payload)
      .in("id", lista)
      .select("id, material_relatorio_id");
    if (error) throw new Error(mensagemErroPedido(error));

    if (campos.etapa_nome !== undefined) {
      const matIds = (data || [])
        .map((item) => item.material_relatorio_id)
        .filter((id) => id != null);
      if (matIds.length) {
        await api.updateMateriaisEtapaInIds(matIds, payload.etapa_nome);
      }
    }
    return data || [];
  },

  removerItemDaOrdemCompra: async (itemId) => {
    if (itemId == null) throw new Error("Item inválido.");

    const { data: item, error: errItem } = await supabase
      .from("obra_pedido_itens")
      .select("id, pedido_id, grupo_compra_id")
      .eq("id", itemId)
      .maybeSingle();
    if (errItem) throw new Error(mensagemErroPedido(errItem));
    if (!item) throw new Error("Material não encontrado.");
    if (item.grupo_compra_id == null) {
      throw new Error("Este material não está numa ordem de compra.");
    }

    const grupoId = item.grupo_compra_id;

    const { error: errUp } = await supabase
      .from("obra_pedido_itens")
      .update({ grupo_compra_id: null })
      .eq("id", itemId);
    if (errUp) throw new Error(mensagemErroPedido(errUp));

    const { data: restantes, error: errCount } = await supabase
      .from("obra_pedido_itens")
      .select("id")
      .eq("grupo_compra_id", grupoId);
    if (errCount) throw new Error(mensagemErroPedido(errCount));

    if (!(restantes || []).length) {
      await supabase
        .from("obra_pedido_grupos_compra")
        .delete()
        .eq("id", grupoId);
    }

    return api.getPedidoGruposCompra(item.pedido_id);
  },

  updateObraPedidoStatus: async (pedidoId, status) => {
    const novo = String(status || "").trim();
    if (!pedidoId || !novo) {
      throw new Error("Pedido e status são obrigatórios.");
    }
    await atualizarCamposPedido(pedidoId, {
      status: novo,
      status_manual: true,
      updated_at: new Date().toISOString(),
    });
    return api.getObraPedidoById(pedidoId);
  },

  restaurarStatusPedidoAutomatico: async (pedidoId) => {
    if (!pedidoId) throw new Error("Pedido inválido.");
    await atualizarCamposPedido(pedidoId, {
      status_manual: false,
      updated_at: new Date().toISOString(),
    });
    await sincronizarStatusPedidoComOrdens(pedidoId);
    return api.getObraPedidoById(pedidoId);
  },

  getPedidoGruposCompra: async (pedidoId) => {
    if (pedidoId == null) return [];
    const { data: grupos, error: errG } = await supabase
      .from("obra_pedido_grupos_compra")
      .select("*")
      .eq("pedido_id", pedidoId)
      .order("numero", { ascending: true });
    if (errG) {
      if (errG.code === "42P01") return [];
      throw new Error(mensagemErroPedido(errG));
    }

    const { data: itens, error: errI } = await supabase
      .from("obra_pedido_itens")
      .select(
        "id, pedido_id, material, quantidade, unidade, data_entrega, grupo_compra_id, material_relatorio_id, fornecedor_id, data_pagamento, valor, etapa_nome",
      )
      .eq("pedido_id", pedidoId);
    if (errI) throw new Error(mensagemErroPedido(errI));

    const porGrupo = {};
    const semGrupo = [];
    for (const item of itens || []) {
      const norm = itemPedidoComMaterialMaiusculo(item);
      if (item.grupo_compra_id != null) {
        const gid = item.grupo_compra_id;
        if (!porGrupo[gid]) porGrupo[gid] = [];
        porGrupo[gid].push(norm);
      } else {
        semGrupo.push(norm);
      }
    }

    return {
      grupos: (grupos || []).map((g) => ({
        ...g,
        itens: porGrupo[g.id] || [],
      })),
      itensSemGrupo: semGrupo,
    };
  },

  _aplicarFornecedorItensGrupo: async (grupoId, fornecedorId) => {
    const fid = fornecedorId || null;
    const { error } = await supabase
      .from("obra_pedido_itens")
      .update({ fornecedor_id: fid })
      .eq("grupo_compra_id", grupoId);
    if (error) throw new Error(mensagemErroPedido(error));
  },

  _aplicarEtapaItensGrupo: async (grupoId, etapaNome) => {
    const etapa = etapaNome ? String(etapaNome).trim() : null;
    const { data, error } = await supabase
      .from("obra_pedido_itens")
      .update({ etapa_nome: etapa })
      .eq("grupo_compra_id", grupoId)
      .select("id, material_relatorio_id");
    if (error) throw new Error(mensagemErroPedido(error));

    const matIds = (data || [])
      .map((item) => item.material_relatorio_id)
      .filter((id) => id != null);
    if (matIds.length) {
      await api.updateMateriaisEtapaInIds(matIds, etapa);
    }
  },

  updateGrupoCompraFornecedor: async (grupoId, fornecedorId) => {
    if (!grupoId) throw new Error("Grupo inválido.");
    await api._aplicarFornecedorItensGrupo(grupoId, fornecedorId || null);
    const { data: grupo } = await supabase
      .from("obra_pedido_grupos_compra")
      .select("pedido_id")
      .eq("id", grupoId)
      .maybeSingle();
    return api.getPedidoGruposCompra(grupo?.pedido_id);
  },

  updateGrupoCompraEtapa: async (grupoId, etapaNome) => {
    if (!grupoId) throw new Error("Grupo inválido.");
    await api._aplicarEtapaItensGrupo(grupoId, etapaNome || null);
    const { data: grupo } = await supabase
      .from("obra_pedido_grupos_compra")
      .select("pedido_id")
      .eq("id", grupoId)
      .maybeSingle();
    return api.getPedidoGruposCompra(grupo?.pedido_id);
  },

  criarOrdensCompra: async ({
    pedidoId,
    emitente,
    itemIds,
    fornecedorId,
    etapaNome,
    separarPorItem = false,
  }) => {
    const pedido = await api.getObraPedidoById(pedidoId);
    if (!pedido) throw new Error("Pedido não encontrado.");

    const ids = (Array.isArray(itemIds) ? itemIds : [])
      .map((id) => Number(id))
      .filter((id) => Number.isFinite(id));
    if (!ids.length) {
      throw new Error("Selecione pelo menos um material.");
    }

    const emit = String(emitente || "montezuma").trim();
    if (!["cliente", "montezuma"].includes(emit)) {
      throw new Error("Emitente inválido.");
    }

    const { data: itensDb, error: errItens } = await supabase
      .from("obra_pedido_itens")
      .select("id, pedido_id, grupo_compra_id, material")
      .eq("pedido_id", pedidoId)
      .in("id", ids);
    if (errItens) throw new Error(mensagemErroPedido(errItens));

    if ((itensDb || []).length !== ids.length) {
      throw new Error("Alguns materiais não pertencem a este pedido.");
    }
    const jaEmGrupo = (itensDb || []).filter((i) => i.grupo_compra_id != null);
    if (jaEmGrupo.length) {
      throw new Error(
        "Um ou mais materiais já pertencem a outra ordem de compra.",
      );
    }

    const { data: existentes } = await supabase
      .from("obra_pedido_grupos_compra")
      .select("numero")
      .eq("pedido_id", pedidoId)
      .order("numero", { ascending: false })
      .limit(1);
    let proximoNumero = (existentes?.[0]?.numero ?? 0) + 1;

    const criados = [];

    const criarGrupoComItens = async (listaIds) => {
      const { data: grupo, error: errG } = await supabase
        .from("obra_pedido_grupos_compra")
        .insert({
          pedido_id: pedidoId,
          numero: proximoNumero,
          emitente: emit,
          status: "Pendente",
        })
        .select()
        .single();
      if (errG) throw new Error(mensagemErroPedido(errG));
      proximoNumero += 1;

      const { error: errUp } = await supabase
        .from("obra_pedido_itens")
        .update({
          grupo_compra_id: grupo.id,
          ...(etapaNome ? { etapa_nome: String(etapaNome).trim() } : {}),
        })
        .in("id", listaIds)
        .eq("pedido_id", pedidoId)
        .is("grupo_compra_id", null);
      if (errUp) throw new Error(mensagemErroPedido(errUp));

      if (fornecedorId) {
        await api._aplicarFornecedorItensGrupo(grupo.id, fornecedorId);
      }

      criados.push(grupo);
    };

    if (separarPorItem) {
      for (const itemId of ids) {
        await criarGrupoComItens([itemId]);
      }
    } else {
      await criarGrupoComItens(ids);
    }

    const completo = await api.getPedidoGruposCompra(pedidoId);
    const idsCriados = new Set(criados.map((g) => g.id));
    return {
      ...completo,
      gruposCriados: (completo.grupos || []).filter((g) =>
        idsCriados.has(g.id),
      ),
    };
  },

  updateGrupoCompraStatus: async (grupoId, status) => {
    const novo = String(status || "").trim();
    if (!grupoId || !novo) throw new Error("Grupo e status são obrigatórios.");

    const { data: grupo, error } = await supabase
      .from("obra_pedido_grupos_compra")
      .update({ status: novo, updated_at: new Date().toISOString() })
      .eq("id", grupoId)
      .select()
      .single();
    if (error) throw new Error(mensagemErroPedido(error));

    if (novo === "Aprovado") {
      await api._sincronizarGrupoCompraComMateriais(grupoId);
    }

    const pedidoId = grupo.pedido_id;
    await sincronizarStatusPedidoComOrdens(pedidoId);
    return api.getPedidoGruposCompra(pedidoId);
  },

  _sincronizarGrupoCompraComMateriais: async (grupoId) => {
    const { data: grupoRow, error: errG } = await supabase
      .from("obra_pedido_grupos_compra")
      .select("pedido_id")
      .eq("id", grupoId)
      .maybeSingle();
    if (errG) throw new Error(mensagemErroPedido(errG));
    if (!grupoRow?.pedido_id) return;

    let { data: pedidoRow, error: errP } = await supabase
      .from("obra_pedidos")
      .select("obra_id, desconto_valor, desconto_percentual, desconto_modo")
      .eq("id", grupoRow.pedido_id)
      .maybeSingle();
    if (errP && erroPorColunaAusente(errP, "desconto")) {
      const fb = await supabase
        .from("obra_pedidos")
        .select("obra_id")
        .eq("id", grupoRow.pedido_id)
        .maybeSingle();
      if (fb.error) throw new Error(mensagemErroPedido(fb.error));
      pedidoRow = fb.data;
    } else if (errP) {
      throw new Error(mensagemErroPedido(errP));
    }

    const obraId = pedidoRow?.obra_id;
    if (obraId == null) return;

    const { data: itensPedido } = await supabase
      .from("obra_pedido_itens")
      .select("valor")
      .eq("pedido_id", grupoRow.pedido_id);
    const jaDiluido = marcarDescontoDiluido(pedidoRow);
    const fator = jaDiluido
      ? 1
      : fatorDescontoPedido(
          resumoValoresPedido(itensPedido || [], pedidoRow || {}),
        );

    let { data: itens, error: errI } = await supabase
      .from("obra_pedido_itens")
      .select(
        "id, material, quantidade, unidade, data_entrega, material_relatorio_id, fornecedor_id, data_pagamento, valor, etapa_nome",
      )
      .eq("grupo_compra_id", grupoId);
    if (errI && erroPorColunaAusente(errI, "data_pagamento")) {
      ({ data: itens, error: errI } = await supabase
        .from("obra_pedido_itens")
        .select(
          "id, material, quantidade, unidade, data_entrega, material_relatorio_id, fornecedor_id, valor, etapa_nome",
        )
        .eq("grupo_compra_id", grupoId));
    }
    if (errI) throw new Error(mensagemErroPedido(errI));

    const dataAtual = new Date().toISOString().split("T")[0];
    const pendentes = (itens || []).filter(
      (item) => item.material_relatorio_id == null,
    );

    await Promise.all(
      pendentes.map(async (item) => {
        const valorNum =
          item.valor != null && item.valor !== "" ? Number(item.valor) : 0;
        const valorComDesconto = arredondarMoeda(
          (Number.isFinite(valorNum) ? valorNum : 0) * fator,
        );

        const payload = {
          obra_id: obraId,
          material: normalizarNomeMaterial(item.material),
          quantidade: `${item.quantidade} ${item.unidade || "Un."}`,
          valor: valorComDesconto,
          fornecedor_id: item.fornecedor_id || null,
          data_solicitacao: dataAtual,
          data_vencimento: dataVencimentoDoItemPedido(item),
          status_financeiro: "Aguardando pagamento",
          status: "Aguardando entrega",
          etapa_nome: item.etapa_nome || null,
        };

        let { data: mat, error: errM } = await supabase
          .from("relatorio_materiais")
          .insert(payload)
          .select("*")
          .single();

        if (errM && /fornecedor/i.test(errM.message || "")) {
          ({ data: mat, error: errM } = await supabase
            .from("relatorio_materiais")
            .insert({ ...payload, fornecedor_id: null })
            .select("*")
            .single());
        }
        if (errM) {
          console.error("[grupo compra] sync material:", errM);
          return;
        }

        if (mat?.id) {
          if (mat.fornecedor_id) {
            try {
              await upsertContaPagarFromMaterial(mat);
            } catch (errAp) {
              console.error("[grupo compra] sync conta a pagar:", errAp);
            }
          }
          try {
            await upsertExtratoFromMaterial(mat);
          } catch (errEx) {
            console.error("[grupo compra] sync extrato:", errEx);
          }
          await supabase
            .from("obra_pedido_itens")
            .update({ material_relatorio_id: mat.id })
            .eq("id", item.id);
        }
      }),
    );

    const vinculados = (itens || []).filter(
      (item) => item.material_relatorio_id != null,
    );
    await Promise.all(
      vinculados.map(async (item) => {
        const { data: mat, error: errMat } = await supabase
          .from("relatorio_materiais")
          .select("*")
          .eq("id", item.material_relatorio_id)
          .maybeSingle();
        if (errMat || !mat) return;
        const valorPedido =
          item.valor != null && item.valor !== "" ? Number(item.valor) : 0;
        const valorPedidoComDesconto = arredondarMoeda(
          (Number.isFinite(valorPedido) ? valorPedido : 0) * fator,
        );
        const valorMat = parseFloat(mat.valor) || 0;
        const dataVencimento = dataVencimentoDoItemPedido(item);
        try {
          if (dataVencimento && dataYmdOuNull(mat.data_vencimento) !== dataVencimento) {
            await api.updateMaterialDataVencimento(mat.id, dataVencimento);
          }
          if (valorMat <= 0 && valorPedidoComDesconto > 0) {
            await api.updateMaterialValor(mat.id, valorPedidoComDesconto);
          } else {
            await upsertExtratoFromMaterial(mat);
          }
        } catch (errEx) {
          console.error("[grupo compra] sync extrato existente:", errEx);
        }
      }),
    );
  },

  getCronogramaEventos: async (obraId, de, ate) => {
    if (!obraId) return [];
    const s = String(obraId).trim();
    const oid = /^\d+$/.test(s) ? Number(s) : s;
    let q = supabase.from("cronograma_eventos").select("*").eq("obra_id", oid);
    if (de && ate) {
     q = q.or(
        `and(data_fim.is.null,data_evento.gte.${de},data_evento.lte.${ate}),and(data_fim.not.is.null,data_evento.lte.${ate},data_fim.gte.${de})`,
      );
    } else {
      if (de) q = q.gte("data_evento", de);
      if (ate) q = q.lte("data_evento", ate);
    }
    q = q.order("data_evento", { ascending: true });
    const { data, error } = await q;
    if (error) throw error;
    return Array.isArray(data) ? data : [];
  },

  addCronogramaEvento: async (dados) => {
    const { data, error } = await supabase
      .from("cronograma_eventos")
      .insert(dados)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  deleteCronogramaEvento: async (id) => {
    const { error } = await supabase
      .from("cronograma_eventos")
      .delete()
      .eq("id", id);
    if (error) throw error;
  },

  getProjecoes: async () => {
    const { data, error } = await supabase
      .from("projecoes")
      .select("*")
      .order("data_proposta", { ascending: false });
    if (error) throw error;
    return data || [];
  },

  getProjecaoById: async (id) => {
    if (!id) return null;
    const { data, error } = await supabase
      .from("projecoes")
      .select("*")
      .eq("id", id)
      .maybeSingle();
    if (error) throw error;
    return data;
  },

  createProjecao: async (payload) => {
    const derivados = projecaoPayloadComValoresDerivados(payload);
    const row = omitUndefined({
      nome: payload.nome?.trim(),
      cliente_nome: payload.cliente_nome?.trim() || null,
      contato: payload.contato?.trim() || null,
      endereco_obra: payload.endereco_obra?.trim() || null,
      descricao: payload.descricao?.trim() || null,
      status: payload.status || "Rascunho",
      data_proposta:
        payload.data_proposta || new Date().toISOString().slice(0, 10),
      valor_documentacao: derivados.valor_documentacao,
      valor_projeto: derivados.valor_projeto,
      valor_obra: derivados.valor_obra,
      itens: derivados.itens,
      observacoes: payload.observacoes?.trim() || null,
      ...projecaoValoresDetalhadosPayload(payload),
      exibir_valores_detalhados: payload.exibir_valores_detalhados,
    });
    if (!row.nome) throw new Error("Nome da projeção é obrigatório.");
    const { data, error } = await supabase
      .from("projecoes")
      .insert([row])
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  updateProjecao: async (id, dados) => {
    if (!id) throw new Error("ID da projeção é obrigatório.");
    const derivados =
      dados.itens != null ? projecaoPayloadComValoresDerivados(dados) : null;
    const limpo = omitUndefined({
      nome: dados.nome?.trim(),
      cliente_nome: dados.cliente_nome?.trim(),
      contato: dados.contato?.trim(),
      endereco_obra: dados.endereco_obra?.trim(),
      descricao: dados.descricao?.trim(),
      status: dados.status,
      data_proposta: dados.data_proposta,
      valor_documentacao: derivados?.valor_documentacao,
      valor_projeto: derivados?.valor_projeto,
      valor_obra: derivados?.valor_obra,
      itens: derivados?.itens,
      observacoes: dados.observacoes?.trim(),
      ...projecaoValoresDetalhadosPayload(dados),
      exibir_valores_detalhados: dados.exibir_valores_detalhados,
    });
    const { data, error } = await supabase
      .from("projecoes")
      .update(limpo)
      .eq("id", id)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  deleteProjecao: async (id) => {
    if (!id) throw new Error("ID da projeção é obrigatório.");
    const { error } = await supabase.from("projecoes").delete().eq("id", id);
    if (error) throw error;
  },

  getHomeDashboardCounts: async () => {
    const daqui2 = new Date();
    daqui2.setDate(daqui2.getDate() + 2);
    const daqui2Str = daqui2.toISOString().slice(0, 10);

    const hoje = new Date();
    const anoAtual = hoje.getFullYear();
    const mesAtual = hoje.getMonth() + 1;
    const mesStr = String(mesAtual).padStart(2, "0");
    const primeiroDiaMes = `${anoAtual}-${mesStr}-01`;
    const ultimoDiaMes = new Date(anoAtual, mesAtual, 0).getDate();
    const fimMes = `${anoAtual}-${mesStr}-${String(ultimoDiaMes).padStart(2, "0")}`;

    const [
      obrasRows,
      processosRows,
      pendenciasEntradas,
      pendenciasSaida,
      tarefas,
    ] = await Promise.all([
      supabase
        .from("obras")
        .select("status")
        .eq("active", true)
        .eq("status", "Em andamento"),
      supabase
        .from("clientes")
        .select("status")
        .in("escritorio_id", ESCRITORIOS_ARQUITETURA)
        .in("status", ["Prefeitura", "Caixa", "Cartorio", "Obra"]),
      supabase
        .from("entradas")
        .select("id", { count: "exact", head: true })
        .eq("escritorio_id", ID_MONTEZUMA)
        .eq("validacao", 0)
        .gte("data", primeiroDiaMes)
        .lte("data", fimMes),
      supabase
        .from("saida")
        .select("id", { count: "exact", head: true })
        .eq("escritorio_id", ID_MONTEZUMA)
        .eq("validacao", 0)
        .gte("data", primeiroDiaMes)
        .lte("data", fimMes),
      supabase
        .from("tarefas")
        .select("id", { count: "exact", head: true })
        .neq("status", TAREFA_STATUS.concluida)
        .or(`prioridade.eq.Alta,data_conclusao.lte.${daqui2Str}`),
    ]);

    if (obrasRows.error) throw obrasRows.error;
    if (processosRows.error) throw processosRows.error;
    if (pendenciasEntradas.error) throw pendenciasEntradas.error;
    if (pendenciasSaida.error) throw pendenciasSaida.error;
    if (tarefas.error) throw tarefas.error;

    const obrasLista = obrasRows.data ?? [];
    const processosLista = processosRows.data ?? [];
    const pendenciasEntradasCount = pendenciasEntradas.count ?? 0;
    const pendenciasSaidaCount = pendenciasSaida.count ?? 0;

    const processosPorStatus = processosLista.reduce(
      (acc, item) => {
        acc[item.status] = (acc[item.status] ?? 0) + 1;
        return acc;
      },
      { Prefeitura: 0, Caixa: 0, Cartorio: 0, Obra: 0 },
    );

    return {
      obrasAtivas: obrasLista.length,
      obrasEmAndamento: obrasLista.filter((o) => o.status === "Em andamento")
        .length,
      obrasAguardando: obrasLista.filter(
        (o) => o.status === "Aguardando iniciação",
      ).length,
      processos: processosLista.length,
      processosPrefeitura: processosPorStatus.Prefeitura,
      processosCaixa: processosPorStatus.Caixa,
      processosCartorio: processosPorStatus.Cartorio,
      processosObra: processosPorStatus.Obra,
      pendencias: pendenciasEntradasCount + pendenciasSaidaCount,
      pendenciasEntradas: pendenciasEntradasCount,
      pendenciasSaida: pendenciasSaidaCount,
      mesReferencia: hoje.toLocaleDateString("pt-BR", {
        month: "short",
        year: "numeric",
      }),
      tarefas: tarefas.count ?? 0,
    };
  },

  getObrasFinanceiroParaRelatorioGlobal: async () => {
    const { data, error } = await supabase
      .from("obras")
      .select(
        `id, cliente, local, status, active, clientes!cliente_id(nome, tipo),
        materiais:relatorio_materiais(id, material, quantidade, valor, data_solicitacao, data_vencimento, etapa_nome, fornecedores(nome), contas_pagar_fornecedor(id, status_pagamento)),
        maoDeObra:relatorio_mao_de_obra(id, tipo, profissional, valor_cobrado, valor_orcado, valor_pago, saldo, data_solicitacao, validacao, etapa_nome),
        locacoes:relatorio_locacoes(id, equipamento, valor, data_coleta, data_vencimento, validacao, status_financeiro, etapa_nome),
        relatorioExtrato:relatorio_extrato(id, descricao, tipo, valor, data, status_financeiro, material_id, mao_de_obra_id, locacao_id, etapa_nome)`,
      )
      .eq("active", true)
      .order("cliente", { ascending: true });
    if (error) throw error;
    return (data || []).map((obra) => ({
      ...obra,
      materiais: anexarStatusPagamentoFornecedor(
        normalizarMateriaisLista(obra.materiais),
      ),
    }));
  },

  getRelatoriosDiretoriaPeriodo: async ({ ano, mes } = {}) => {
    const semanaInicios =
      ano != null && mes != null
        ? semanasDoMes(ano, mes).map((s) => s.inicio)
        : [];

    if (semanaInicios.length === 0 && (ano == null || mes == null)) {
      const { data, error } = await supabase
        .from("relatorios_diretoria")
        .select("*")
        .order("semana_inicio", { ascending: true })
        .order("modalidade", { ascending: true });
      if (error) throw error;
      return data || [];
    }

    const queries = [];

    if (semanaInicios.length > 0) {
      queries.push(
        supabase
          .from("relatorios_diretoria")
          .select("*")
          .in("semana_inicio", semanaInicios),
      );
    }

    if (ano != null && mes != null) {
      queries.push(
        supabase
          .from("relatorios_diretoria")
          .select("*")
          .eq("ano", ano)
          .eq("mes", mes),
      );
    }

    const results = await Promise.all(queries);
    for (const { error } of results) {
      if (error) throw error;
    }

    const merged = results.flatMap((r) => r.data || []);
    const byId = new Map();
    merged.forEach((row) => {
      if (row?.id) byId.set(row.id, row);
    });

    return Array.from(byId.values()).sort((a, b) => {
      const sa = a.semana_inicio || "";
      const sb = b.semana_inicio || "";
      if (sa !== sb) return sa.localeCompare(sb);
      return String(a.modalidade).localeCompare(String(b.modalidade));
    });
  },

  getRelatoriosDiretoriaSemana: async (semanaInicio) => {
    if (!semanaInicio) return [];
    const inicio = String(semanaInicio).slice(0, 10);

    const { data, error } = await supabase
      .from("relatorios_diretoria")
      .select("*")
      .eq("semana_inicio", inicio)
      .order("modalidade", { ascending: true });

    if (error) throw error;
    return data || [];
  },

  upsertRelatorioDiretoria: async (payload) => {
    const {
      modalidade,
      ano,
      mes,
      semana_ref,
      semana_inicio,
      conteudo,
      criado_por,
    } = payload || {};
    if (!modalidade) throw new Error("Modalidade é obrigatória.");

    const inicio =
      semana_inicio != null ? String(semana_inicio).slice(0, 10) : null;

    if (!inicio) {
      throw new Error("Semana de referência é obrigatória.");
    }

    let userId = criado_por;
    if (!userId) {
      const { data: authData } = await supabase.auth.getUser();
      userId = authData?.user?.id ?? null;
    }

    let anoSalvar = ano;
    let mesSalvar = mes;
    let semanaRefSalvar = semana_ref;

    const d = new Date(`${inicio}T12:00:00`);
    if (!Number.isNaN(d.getTime())) {
      anoSalvar = d.getFullYear();
      mesSalvar = d.getMonth() + 1;
      const idx = semanasDoMes(anoSalvar, mesSalvar).findIndex(
        (s) => s.inicio === inicio,
      );
      semanaRefSalvar = idx >= 0 ? idx + 1 : (semana_ref ?? 1);
    }

    const row = {
      modalidade,
      ano: Number(anoSalvar),
      mes: Number(mesSalvar),
      semana_ref: Number(semanaRefSalvar ?? 1),
      semana_inicio: inicio,
      conteudo: conteudo && typeof conteudo === "object" ? conteudo : {},
      updated_at: new Date().toISOString(),
    };
    if (userId) row.criado_por = userId;

    const { data: existente, error: errBusca } = await supabase
      .from("relatorios_diretoria")
      .select("id")
      .eq("modalidade", modalidade)
      .eq("semana_inicio", inicio)
      .maybeSingle();
    if (errBusca) throw errBusca;

    if (existente?.id) {
      const { criado_por: _c, modalidade: _m, ...patch } = row;
      const { data, error } = await supabase
        .from("relatorios_diretoria")
        .update(patch)
        .eq("id", existente.id)
        .select()
        .single();
      if (error) throw error;
      return data;
    }

    const { data, error } = await supabase
      .from("relatorios_diretoria")
      .insert(row)
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  deleteRelatorioDiretoria: async (id) => {
    if (!id) throw new Error("ID do relatório é obrigatório.");
    const { error } = await supabase
      .from("relatorios_diretoria")
      .delete()
      .eq("id", id);
    if (error) throw error;
  },

  proximoNumeroOS: async (escritorioId) => {
    if (!escritorioId) throw new Error("escritorio_id obrigatório.");
    const { data, error } = await supabase
      .from("ordens_servico")
      .select("numero")
      .eq("escritorio_id", escritorioId)
      .order("numero", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error) throw error;
    return (data?.numero ?? 0) + 1;
  },

  listOrdensServico: async ({ escritorioId } = {}) => {
    let query = supabase
      .from("ordens_servico")
      .select("*")
      .order("data_emissao", { ascending: false })
      .order("numero", { ascending: false });

    if (escritorioId) {
      query = query.eq("escritorio_id", escritorioId);
    }

    const { data, error } = await query;
    if (error) throw error;
    return enrichOrdensServicoComUsuarios(Array.isArray(data) ? data : []);
  },

  getOrdemServicoById: async (id) => {
    if (!id) return null;
    const { data, error } = await supabase
      .from("ordens_servico")
      .select("*")
      .eq("id", id)
      .maybeSingle();
    if (error) throw error;
    if (!data) return null;
    return enrichOrdensServicoComUsuarios(data);
  },

  createOrdemServico: async (payload) => {
    if (!payload?.escritorio_id) {
      throw new Error("escritorio_id obrigatório.");
    }
    if (!payload?.criador_id) {
      throw new Error("criador_id obrigatório.");
    }

    const numero =
      payload.numero ??
      (await (async () => {
        const { data, error } = await supabase
          .from("ordens_servico")
          .select("numero")
          .eq("escritorio_id", payload.escritorio_id)
          .order("numero", { ascending: false })
          .limit(1)
          .maybeSingle();
        if (error) throw error;
        return (data?.numero ?? 0) + 1;
      })());

    const row = omitUndefined({
      numero,
      escritorio_id: payload.escritorio_id,
      criador_id: payload.criador_id,
      responsavel_id: payload.responsavel_id || null,
      status: payload.status || "pendente",
      data_emissao: payload.data_emissao || new Date().toISOString().slice(0, 10),
      cliente_id: payload.cliente_id || null,
      responsavel_tecnico: payload.responsavel_tecnico || null,
      cliente_nome: payload.cliente_nome || null,
      cliente_telefone: payload.cliente_telefone || null,
      cliente_email: payload.cliente_email || null,
      endereco_rua: payload.endereco_rua || null,
      endereco_numero: payload.endereco_numero || null,
      endereco_bairro: payload.endereco_bairro || null,
      endereco_projeto: payload.endereco_projeto || null,
      objeto_servico: payload.objeto_servico || null,
      escopo: Array.isArray(payload.escopo) ? payload.escopo : [],
      escopo_outro: normalizarOutrosJsonb(payload.escopo_outro),
      descricao_servicos: payload.descricao_servicos || null,
      data_inicio: payload.data_inicio || null,
      data_entrega_prevista: payload.data_entrega_prevista || null,
      observacoes_prazos: payload.observacoes_prazos || null,
      valor_total:
        payload.valor_total != null && payload.valor_total !== ""
          ? Number(payload.valor_total)
          : null,
      formas_pagamento: Array.isArray(payload.formas_pagamento)
        ? payload.formas_pagamento
        : [],
      forma_pagamento_outro: normalizarOutrosJsonb(payload.forma_pagamento_outro),
      responsabilidades_cliente: payload.responsabilidades_cliente || null,
      observacoes_gerais: payload.observacoes_gerais || null,
      updated_at: new Date().toISOString(),
    });

    const { data, error } = await supabase
      .from("ordens_servico")
      .insert(row)
      .select("*")
      .single();
    if (error) throw error;
    return data;
  },

  updateOrdemServico: async (id, payload) => {
    if (!id) throw new Error("ID da OS é obrigatório.");
    const limpo = { ...payload };
    delete limpo.id;
    delete limpo.numero;
    delete limpo.criador_id;
    delete limpo.escritorio_id;
    if (limpo.valor_total != null && limpo.valor_total !== "") {
      limpo.valor_total = Number(limpo.valor_total);
    }
    limpo.updated_at = new Date().toISOString();
    const cleaned = omitUndefined(limpo);

    const { data, error } = await supabase
      .from("ordens_servico")
      .update(cleaned)
      .eq("id", id)
      .select("*")
      .single();
    if (error) throw error;
    return data;
  },

  concluirOrdemServico: async (id, usuarioId, responsavelId = null) => {
    if (!id) throw new Error("ID da OS é obrigatório.");
    const agora = new Date().toISOString();
    const patch = {
      status: "concluida",
      data_conclusao: agora,
      concluido_por_id: usuarioId || null,
      updated_at: agora,
    };
    if (
      responsavelId &&
      usuarioId &&
      String(usuarioId) === String(responsavelId)
    ) {
      patch.assinatura_responsavel_em = agora;
    }
    const { data, error } = await supabase
      .from("ordens_servico")
      .update(patch)
      .eq("id", id)
      .select("*")
      .single();
    if (error) throw error;
    return enrichOrdensServicoComUsuarios(data);
  },

  assinarOrdemServicoEmissor: async (id, usuarioId) => {
    if (!id) throw new Error("ID da OS é obrigatório.");
    const { data: os, error: fetchErr } = await supabase
      .from("ordens_servico")
      .select("id, criador_id, status, assinatura_emissor_em")
      .eq("id", id)
      .maybeSingle();
    if (fetchErr) throw fetchErr;
    if (!os) throw new Error("Ordem de serviço não encontrada.");
    if (os.status !== "concluida") {
      throw new Error("A OS precisa estar concluída para assinar como emissor.");
    }
    if (String(os.criador_id) !== String(usuarioId)) {
      throw new Error("Apenas o emissor pode assinar neste campo.");
    }
    if (os.assinatura_emissor_em) {
      throw new Error("Esta OS já foi assinada pelo emissor.");
    }
    const agora = new Date().toISOString();
    const { data, error } = await supabase
      .from("ordens_servico")
      .update({
        assinatura_emissor_em: agora,
        updated_at: agora,
      })
      .eq("id", id)
      .select("*")
      .single();
    if (error) throw error;
    return enrichOrdensServicoComUsuarios(data);
  },

  assinarOrdemServicoResponsavel: async (id, usuarioId) => {
    if (!id) throw new Error("ID da OS é obrigatório.");
    const { data: os, error: fetchErr } = await supabase
      .from("ordens_servico")
      .select(
        "id, responsavel_id, status, assinatura_responsavel_em",
      )
      .eq("id", id)
      .maybeSingle();
    if (fetchErr) throw fetchErr;
    if (!os) throw new Error("Ordem de serviço não encontrada.");
    if (os.status !== "concluida") {
      throw new Error("A OS precisa estar concluída para assinar como responsável.");
    }
    if (!os.responsavel_id || String(os.responsavel_id) !== String(usuarioId)) {
      throw new Error("Apenas o responsável designado pode assinar neste campo.");
    }
    if (os.assinatura_responsavel_em) {
      throw new Error("Esta OS já foi assinada pelo responsável.");
    }
    const agora = new Date().toISOString();
    const { data, error } = await supabase
      .from("ordens_servico")
      .update({
        assinatura_responsavel_em: agora,
        updated_at: agora,
      })
      .eq("id", id)
      .select("*")
      .single();
    if (error) throw error;
    return enrichOrdensServicoComUsuarios(data);
  },

  deleteOrdemServico: async (id) => {
    if (!id) throw new Error("ID da OS é obrigatório.");
    const { error } = await supabase.from("ordens_servico").delete().eq("id", id);
    if (error) throw error;
  },

  listUsuariosDestinatariosOS: async ({ variant = "montezuma", escritorioId } = {}) => {
    let query = supabase
      .from("usuarios")
      .select("id, nome, tipo, escritorio_id, subclasses")
      .order("nome", { ascending: true });
    if (variant === "vogelkop" && escritorioId) {
      query = query.eq("escritorio_id", escritorioId);
    }
    const { data, error } = await query;
    if (error) throw error;
    return Array.isArray(data) ? data : [];
  },

  listUsuariosSistema: async () => {
    const { data, error } = await supabase
      .from("usuarios")
      .select("id, nome, tipo, escritorio_id, escritorio, subclasses, assinatura_url")
      .neq("tipo", "cliente")
      .order("nome", { ascending: true });
    if (error) throw error;
    return Array.isArray(data) ? data : [];
  },

  resolverFotosUsuariosStorage: async () => {
    const map = new Map();
    const regex = /^admin_([0-9a-f-]{36})_/i;

    const { data: files, error } = await supabase.storage
      .from("fotos_clientes")
      .list("admins", {
        limit: 1000,
        sortBy: { column: "updated_at", order: "desc" },
      });

    if (!error && Array.isArray(files)) {
      for (const file of files) {
        if (!file?.name || file.name === ".emptyFolderPlaceholder") continue;
        const match = file.name.match(regex);
        if (!match || map.has(match[1])) continue;
        const { data: publicUrlData } = supabase.storage
          .from("fotos_clientes")
          .getPublicUrl(`admins/${file.name}`);
        map.set(match[1], publicUrlData.publicUrl);
      }
      return map;
    }

    try {
      const json = await api._chamarEdgeUsuarioAuth({ acao: "listar_fotos" });
      const fotos = json?.fotos ?? {};
      for (const [uid, url] of Object.entries(fotos)) {
        if (uid && url) map.set(uid, url);
      }
    } catch (e) {
      console.warn("resolverFotosUsuariosStorage fallback:", e);
    }
    return map;
  },

  resolverFotoUsuarioStorage: async (userId) => {
    if (!userId) return null;
    const map = await api.resolverFotosUsuariosStorage();
    return map.get(String(userId)) ?? null;
  },

  listUsuariosSistemaComFotos: async () => {
    const [usuarios, fotosMap] = await Promise.all([
      api.listUsuariosSistema(),
      api.resolverFotosUsuariosStorage(),
    ]);
    return usuarios.map((u) => ({
      ...u,
      foto: fotosMap.get(String(u.id)) ?? null,
    }));
  },

  _chamarEdgeUsuarioAuth: async (body) => {
    const { data: sessionData } = await supabase.auth.getSession();
    const token = sessionData?.session?.access_token;
    if (!token) throw new Error("Sessão expirada. Faça login novamente.");

    const supabaseUrl = (import.meta.env.VITE_SUPABASE_URL || "").trim();
    const anonKey = (import.meta.env.VITE_SUPABASE_ANON_KEY || "").trim();
    const res = await fetch(
      `${supabaseUrl}/functions/v1/atualizar-usuario-auth`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          apikey: anonKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      },
    );
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(json.erro || "Erro na operação de autenticação.");
    }
    return json;
  },

  consultarAuthUsuario: async (userId) => {
    if (!userId) throw new Error("ID do usuário é obrigatório.");
    return api._chamarEdgeUsuarioAuth({ acao: "consultar", userId });
  },

  atualizarCredenciaisUsuario: async (userId, { senha, login } = {}) => {
    if (!userId) throw new Error("ID do usuário é obrigatório.");
    const payload = { acao: "atualizar_credenciais", userId };
    if (senha) payload.senha = senha;
    if (login) payload.login = login;
    return api._chamarEdgeUsuarioAuth(payload);
  },

  atualizarSenhaPropria: async (senha) => {
    if (!senha || String(senha).length < 6) {
      throw new Error("A senha deve ter pelo menos 6 caracteres.");
    }
    const { error } = await supabase.auth.updateUser({ password: senha });
    if (error) {
      throw new Error(error.message || "Não foi possível alterar a senha.");
    }
  },

  getUsuarioSistemaById: async (id) => {
    if (!id) return null;
    const { data, error } = await supabase
      .from("usuarios")
      .select("id, nome, tipo, escritorio_id, escritorio, subclasses, assinatura_url")
      .eq("id", id)
      .maybeSingle();
    if (error) throw error;
    return data;
  },

  updateUsuarioSistema: async (id, payload) => {
    if (!id) throw new Error("ID do usuário é obrigatório.");
    const limpo = { ...payload };
    delete limpo.id;
    delete limpo.login;
    delete limpo.senha;
    const cleaned = omitUndefined(limpo);
    const { data, error } = await supabase
      .from("usuarios")
      .update(cleaned)
      .eq("id", id)
      .select("id, nome, tipo, escritorio_id, escritorio, subclasses, assinatura_url")
      .single();
    if (error) throw error;
    return data;
  },

  createUsuarioSistema: async (payload) => {
    const { data: sessionData } = await supabase.auth.getSession();
    const token = sessionData?.session?.access_token;
    if (!token) throw new Error("Sessão expirada. Faça login novamente.");

    const supabaseUrl = (import.meta.env.VITE_SUPABASE_URL || "").trim();
    const anonKey = (import.meta.env.VITE_SUPABASE_ANON_KEY || "").trim();
    const res = await fetch(`${supabaseUrl}/functions/v1/criar-usuario`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        apikey: anonKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(json.erro || "Não foi possível criar o usuário.");
    }
    return json.usuario;
  },

  uploadAssinaturaUsuario: async (userId, file) => {
    if (!userId || !file) throw new Error("Usuário e arquivo são obrigatórios.");
    const fileExt = (file.name.split(".").pop() || "png").toLowerCase();
    const filePath = `${userId}/assinatura.${fileExt}`;

    const { error: uploadError } = await supabase.storage
      .from("assinaturas_usuarios")
      .upload(filePath, file, { upsert: true, contentType: file.type });
    if (uploadError) {
      throw new Error("Falha ao enviar a imagem da assinatura.");
    }

    const { data: publicUrlData } = supabase.storage
      .from("assinaturas_usuarios")
      .getPublicUrl(filePath);
    const assinaturaUrl = `${publicUrlData.publicUrl}?t=${Date.now()}`;

    const { data, error } = await supabase
      .from("usuarios")
      .update({ assinatura_url: assinaturaUrl })
      .eq("id", userId)
      .select("id, nome, tipo, escritorio_id, escritorio, subclasses, assinatura_url")
      .single();
    if (error) throw error;
    return data;
  },

  removerAssinaturaUsuario: async (userId) => {
    if (!userId) throw new Error("ID do usuário é obrigatório.");
    const { data, error } = await supabase
      .from("usuarios")
      .update({ assinatura_url: null })
      .eq("id", userId)
      .select("id, nome, tipo, escritorio_id, escritorio, subclasses, assinatura_url")
      .single();
    if (error) throw error;
    return data;
  },

  /**
   * Reservas da sala única de reuniões.
   * @param {{ from?: string, to?: string }} [opts] ISO timestamptz bounds
   */
  listReservasSala: async ({ from, to } = {}) => {
    let query = supabase
      .from("reservas_sala")
      .select(
        "id, titulo, cliente_nome, inicio, fim, criado_por, observacoes, created_at, updated_at",
      )
      .order("inicio", { ascending: true });

    // Overlap com a janela [from, to): inicio < to AND fim > from
    if (from) query = query.gt("fim", from);
    if (to) query = query.lt("inicio", to);

    const { data, error } = await query;
    if (error) throw error;
    const rows = Array.isArray(data) ? data : [];
    if (!rows.length) return rows;

    const ids = [
      ...new Set(rows.map((r) => r.criado_por).filter(Boolean).map(String)),
    ];
    if (!ids.length) {
      return rows.map((r) => ({ ...r, responsavel: null }));
    }

    const { data: usuarios, error: errUsuarios } = await supabase
      .from("usuarios")
      .select("id, nome")
      .in("id", ids);
    if (errUsuarios) throw errUsuarios;

    const porId = Object.fromEntries(
      (usuarios || []).map((u) => [String(u.id), { id: u.id, nome: u.nome }]),
    );

    return rows.map((r) => ({
      ...r,
      responsavel: r.criado_por ? porId[String(r.criado_por)] || null : null,
    }));
  },

  /**
   * Busca reserva sobreposta ao intervalo [inicio, fim).
   * @param {{ inicio: string, fim: string, excludeId?: string }}
   */
  findReservaSalaConflito: async ({ inicio, fim, excludeId } = {}) => {
    return buscarConflitoReservaSala({ inicio, fim, excludeId });
  },

  createReservaSala: async (payload) => {
    const titulo = String(payload?.titulo || "").trim();
    const inicio = payload?.inicio;
    const fim = payload?.fim;

    if (!titulo) throw new Error("Título da reunião é obrigatório.");
    if (!inicio || !fim) {
      throw new Error("Horário de início e fim são obrigatórios.");
    }
    if (new Date(fim) <= new Date(inicio)) {
      throw new Error("O horário de fim deve ser após o início.");
    }
    if (new Date(fim) - new Date(inicio) < 30 * 60 * 1000) {
      throw new Error("A reunião deve ter no mínimo 30 minutos.");
    }

    const conflito = await api.findReservaSalaConflito({ inicio, fim });
    if (conflito) {
      throw new Error(formatReservaSalaConflitoMessage(conflito));
    }

    let criadoPor = payload?.criado_por;
    if (!criadoPor) {
      const { data: authData } = await supabase.auth.getUser();
      criadoPor = authData?.user?.id ?? null;
    }

    const row = omitUndefined({
      titulo,
      cliente_nome: payload?.cliente_nome?.trim() || null,
      inicio,
      fim,
      criado_por: criadoPor,
      observacoes: payload?.observacoes?.trim() || null,
    });

    const { data, error } = await supabase
      .from("reservas_sala")
      .insert(row)
      .select()
      .single();

    if (error) {
      if (isReservaSalaOverlapError(error)) {
        const again = await api.findReservaSalaConflito({ inicio, fim });
        throw new Error(
          again
            ? formatReservaSalaConflitoMessage(again)
            : "A sala já está reservada neste horário.",
        );
      }
      throw error;
    }
    return data;
  },

  updateReservaSala: async (id, payload) => {
    if (!id) throw new Error("ID da reserva é obrigatório.");

    const titulo = String(payload?.titulo || "").trim();
    const inicio = payload?.inicio;
    const fim = payload?.fim;

    if (!titulo) throw new Error("Título da reunião é obrigatório.");
    if (!inicio || !fim) {
      throw new Error("Horário de início e fim são obrigatórios.");
    }
    if (new Date(fim) <= new Date(inicio)) {
      throw new Error("O horário de fim deve ser após o início.");
    }
    if (new Date(fim) - new Date(inicio) < 30 * 60 * 1000) {
      throw new Error("A reunião deve ter no mínimo 30 minutos.");
    }

    const conflito = await api.findReservaSalaConflito({
      inicio,
      fim,
      excludeId: id,
    });
    if (conflito) {
      throw new Error(formatReservaSalaConflitoMessage(conflito));
    }

    const row = omitUndefined({
      titulo,
      cliente_nome: payload?.cliente_nome?.trim() || null,
      inicio,
      fim,
      observacoes: payload?.observacoes?.trim() || null,
      updated_at: new Date().toISOString(),
    });

    const { data, error } = await supabase
      .from("reservas_sala")
      .update(row)
      .eq("id", id)
      .select()
      .single();

    if (error) {
      if (isReservaSalaOverlapError(error)) {
        const again = await api.findReservaSalaConflito({
          inicio,
          fim,
          excludeId: id,
        });
        throw new Error(
          again
            ? formatReservaSalaConflitoMessage(again)
            : "A sala já está reservada neste horário.",
        );
      }
      throw error;
    }
    return data;
  },

  deleteReservaSala: async (id) => {
    if (!id) throw new Error("ID da reserva é obrigatório.");
    const { error } = await supabase.from("reservas_sala").delete().eq("id", id);
    if (error) throw error;
    return true;
  },

  getContasPagarPrestador: async () => {
    const { data, error } = await supabase 
    .from("contas_pagar_prestador")
    .select(`
      id, mao_de_obra_id, descricao, valor, status_pagamento, data_pagamento,
      obra_id, prestador_id,
      prestadores ( id, nome ),
      obras ( id, cliente, local )
      `)
    .order("created_at", { ascending: true, nullsFirst: false});
    if (error) throw error;
    return (data || [])
      .map(mapContaPagarPrestadorParaItemFinanceiro);
  },
};


