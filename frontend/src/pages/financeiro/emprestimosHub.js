import { TIPOS_MOVIMENTACAO_OBRA, labelObraResumo } from "../obras/detalhe/utils/obraCaixa";
import { enriquecerEmprestimo } from "./emprestimoLabels";

/**
 * Resume empréstimos globais a partir de transferencia_saida
 * (evita double-count das entradas espelhadas).
 * @deprecated Hub passa a usar agregarEmprestimosLedger
 */
export function agregarEmprestimosHub(movimentacoes = []) {
  const map = new Map();
  let totalEmprestado = 0;
  let qtdMovimentacoes = 0;

  for (const mov of movimentacoes || []) {
    if (mov?.tipo !== TIPOS_MOVIMENTACAO_OBRA.transferencia_saida) continue;

    const valor = parseFloat(mov.valor) || 0;
    totalEmprestado += valor;
    qtdMovimentacoes += 1;

    const origemLabel = labelObraResumo(mov.obra || { id: mov.obra_id });
    const pessoa = String(mov.pessoa_contra || "").trim();
    const escritorioContraId = mov.escritorio_contra_id ?? null;
    const destinoLabel = pessoa
      ? pessoa
      : labelObraResumo(mov.obra_contra || { id: mov.obra_contra_id });
    const destinoKind = escritorioContraId
      ? "escritorio"
      : pessoa
        ? "pessoa"
        : "obra";
    const destinoKey = escritorioContraId
      ? `escritorio:${escritorioContraId}`
      : pessoa
        ? `pessoa:${pessoa.toLowerCase()}`
        : `obra:${mov.obra_contra_id ?? "—"}`;
    const key = `obra:${mov.obra_id}->${destinoKey}`;

    if (!map.has(key)) {
      map.set(key, {
        key,
        origemLabel,
        destinoLabel,
        destinoKind,
        valor: 0,
        qtd: 0,
        ultimaData: mov.data || null,
      });
    }

    const row = map.get(key);
    row.valor += valor;
    row.qtd += 1;
    if (mov.data && (!row.ultimaData || mov.data > row.ultimaData)) {
      row.ultimaData = mov.data;
    }
  }

  const itens = Array.from(map.values()).sort((a, b) => b.valor - a.valor);

  return {
    totalEmprestado,
    qtdRelacoes: itens.length,
    qtdMovimentacoes,
    itens,
  };
}

export function agregarEmprestimosLedger(emprestimos = []) {
  const itens = (emprestimos || [])
    .map((row) => enriquecerEmprestimo(row))
    .filter((row) => (parseFloat(row.saldo_aberto) || 0) > 1e-9)
    .map((row) => ({
      key: row.id,
      origemLabel: row.origemLabel,
      destinoLabel: row.destinoLabel,
      destinoKind: row.destino_tipo,
      valor: parseFloat(row.saldo_aberto) || 0,
      original: parseFloat(row.valor_original) || 0,
      qtd: 1,
      ultimaData: row.data || null,
    }))
    .sort((a, b) => b.valor - a.valor);

  return {
    totalEmprestado: itens.reduce((acc, i) => acc + i.valor, 0),
    qtdRelacoes: itens.length,
    qtdMovimentacoes: itens.length,
    itens,
  };
}

/** Data de concessão no calendário, sem deslocar o dia por fuso. */
export function partesDataConcessao(data) {
  const iso = String(data ?? "").slice(0, 10);
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!match) return null;
  const ano = Number(match[1]);
  const mes = Number(match[2]);
  if (mes < 1 || mes > 12) return null;
  return { ano, mes };
}

/**
 * Faixa contínua do ano mais antigo ao mais recente encontrado na concessão,
 * sempre incluindo o ano de referência. Anos futuros entram quando há concessão
 * antecipada. A lista não é fixa no código.
 */
export function listarAnosConcessao(
  emprestimos = [],
  anoReferencia = new Date().getFullYear(),
) {
  const anos = new Set();
  if (Number.isFinite(anoReferencia)) anos.add(anoReferencia);
  for (const row of emprestimos || []) {
    const partes = partesDataConcessao(row?.data);
    if (partes) anos.add(partes.ano);
  }
  const presentes = Array.from(anos);
  const inicio = Math.min(...presentes);
  const fim = Math.max(...presentes);
  const faixa = [];
  for (let ano = fim; ano >= inicio; ano -= 1) faixa.push(ano);
  return faixa;
}

/** Recorte visual pela data de concessão. `mes` vazio ou "todos" mantém o ano inteiro. */
export function filtrarEmprestimosPorConcessao(
  emprestimos = [],
  { ano, mes } = {},
) {
  const anoNum = Number(ano);
  const mesInformado = mes != null && mes !== "" && mes !== "todos";
  const mesNum = mesInformado ? Number(mes) : null;

  return (emprestimos || []).filter((row) => {
    const partes = partesDataConcessao(row?.data);
    if (!partes || partes.ano !== anoNum) return false;
    if (mesNum != null && partes.mes !== mesNum) return false;
    return true;
  });
}

function chaveParte(tipo, escritorioId, obraId) {
  return tipo === "escritorio"
    ? `escritorio:${escritorioId ?? "—"}`
    : `obra:${obraId ?? "—"}`;
}

function agruparPorParte(rows, getKey, getLabel, getKind) {
  const map = new Map();

  for (const row of rows) {
    const key = getKey(row);
    const valor = parseFloat(row.saldo_aberto) || 0;
    const original = parseFloat(row.valor_original) || 0;
    if (!map.has(key)) {
      map.set(key, {
        key,
        label: getLabel(row),
        kind: getKind(row),
        valor: 0,
        original: 0,
        qtd: 0,
      });
    }
    const item = map.get(key);
    item.valor += valor;
    item.original += original;
    item.qtd += 1;
  }

  return Array.from(map.values()).sort((a, b) => b.valor - a.valor);
}

/** Agrupa empréstimos abertos por quem emprestou (origem) e quem tomou (destino). */
export function agregarEmprestimosPorPapel(emprestimos = []) {
  const abertos = (emprestimos || [])
    .map((row) => enriquecerEmprestimo(row))
    .filter((row) => (parseFloat(row.saldo_aberto) || 0) > 1e-9);

  return {
    totalEmprestado: abertos.reduce(
      (acc, row) => acc + (parseFloat(row.saldo_aberto) || 0),
      0,
    ),
    qtdRelacoes: abertos.length,
    qtdMovimentacoes: abertos.length,
    emprestado: agruparPorParte(
      abertos,
      (row) =>
        chaveParte(row.origem_tipo, row.origem_escritorio_id, row.origem_obra_id),
      (row) => row.origemLabel,
      (row) => row.origem_tipo,
    ),
    tomado: agruparPorParte(
      abertos,
      (row) =>
        chaveParte(
          row.destino_tipo,
          row.destino_escritorio_id,
          row.destino_obra_id,
        ),
      (row) => row.destinoLabel,
      (row) => row.destino_tipo,
    ),
  };
}
