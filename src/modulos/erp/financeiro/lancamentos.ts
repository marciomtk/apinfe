import { z } from 'zod';
import { sql } from 'kysely';
import type { Trx } from '../../../db/contexto.js';
import { naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { zObrigatorio, zTexto } from '../../../core/http.js';

/*
 * Lançamentos financeiros (contas a pagar/receber). O front envia o lançamento COMPLETO (cabeçalho, rateio,
 * parcelas e baixas) e a API valida tudo e grava numa transação: as parcelas, o rateio e as baixas são
 * substituídos pela versão nova. A situação de cada parcela é calculada pelas baixas:
 *   em aberto (sem baixa) · parcial (baixas < valor) · pago (baixas >= valor).
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Id opcional: vazio ou valor que não é uuid (ex.: nome de forma antiga) vira null */
const zRef = z
  .string()
  .nullish()
  .transform((v) => (v && UUID.test(v) ? v : null));
/** AAAA-MM-DD de um dia que existe (2026-13-10 ou 2026-02-30 são recusados aqui, não no banco) */
const zData = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Data inválida')
  .refine((v) => {
    const d = new Date(`${v}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
  }, 'Data inválida');
const zDinheiro = z.coerce.number().min(0).max(1e13).transform((v) => Math.round(v * 100) / 100);
const zAnexos = z
  .array(
    z
      .object({
        id: z.string().max(60),
        forma: z.string().max(20),
        nome: z.string().max(300),
        tipo: z.string().max(60),
        descricao: z.string().max(300),
        /** Arquivo enviado (/api/arquivos); "link" não tem */
        arquivoId: z.string().regex(UUID).nullish(),
      })
      .partial(),
  )
  .max(20)
  .default([]);

const zBaixa = z.object({
  id: zRef,
  data: zData,
  valor: zDinheiro.refine((v) => v > 0, 'Informe o valor pago'),
  juros: zDinheiro.default(0),
  multa: zDinheiro.default(0),
  desconto: zDinheiro.default(0),
  contaId: z.string().regex(UUID, 'Informe a conta'),
  forma: zRef,
});

const zParcela = z.object({
  numero: z.coerce.number().int().min(1).max(999),
  vencimento: zData,
  previsao: zData.nullish(),
  valor: zDinheiro,
  agendado: z.boolean().default(false),
  forma: zRef,
  contaPagamentoId: zRef,
  descricao: z.string().trim().max(250).nullish(),
  observacoes: zTexto(4000),
  anexos: zAnexos,
  baixas: z.array(zBaixa).max(100).default([]),
  /** Saldo marcado como perda (Contas a receber) */
  perda: zDinheiro.default(0),
});

export const zLancamento = z
  .object({
    /** Opcional na criação: o front pode gerar o id (compras e ordens de serviço) */
    id: zRef,
    tipo: z.enum(['despesa', 'receita']),
    fornecedorId: zRef,
    competencia: zData,
    descricao: zObrigatorio(200),
    valor: zDinheiro.refine((v) => v > 0, 'Informe o valor'),
    rateio: z.boolean().default(false),
    categoriaId: zRef,
    centroId: zRef,
    rateios: z
      .array(z.object({ id: z.string().max(60).nullish(), categoriaId: zRef, centroId: zRef, valor: zDinheiro }))
      .max(50)
      .default([]),
    codigoReferencia: zTexto(60),
    repetir: z.boolean().default(false),
    recorrencia: z
      .object({
        cada: z.coerce.number().int().min(1).max(365),
        frequencia: z.enum(['dia', 'semana', 'mes', 'ano']),
        ocorrencias: z.coerce.number().int().min(1).max(360),
        diaCobranca: z.string().max(40).default(''),
      })
      .nullish(),
    parcelamento: z.coerce.number().int().min(0).max(360).default(0),
    intervaloDias: z.coerce.number().int().min(0).max(365).default(30),
    formaPagamento: zRef,
    contaId: zRef,
    observacoes: zTexto(4000),
    anexos: zAnexos,
    origem: z.enum(['manual', 'compra', 'ordem_servico', 'importacao', 'caixa', 'pdv']).default('manual'),
    parcelas: z.array(zParcela).min(1, 'Informe ao menos uma parcela').max(360),
  })
  .superRefine((d, ctx) => {
    const erro = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message });
    if (!d.rateio && !d.categoriaId) erro(['categoriaId'], 'Campo obrigatório');
    if (d.rateio) {
      if (!d.rateios.length) erro(['rateios'], 'Informe as categorias do rateio');
      d.rateios.forEach((r, i) => !r.categoriaId && erro(['rateios', i, 'categoriaId'], 'Campo obrigatório'));
      const soma = d.rateios.reduce((s, r) => s + r.valor, 0);
      if (Math.abs(soma - d.valor) > 0.01) erro(['rateios'], 'Distribua todo o valor do lançamento no rateio');
    }
    const numeros = d.parcelas.map((p) => p.numero);
    if (new Set(numeros).size !== numeros.length) erro(['parcelas'], 'Número de parcela repetido');
    // Recorrente: cada ocorrência tem o valor cheio; parcelado/à vista: as parcelas somam o valor
    if (!d.repetir) {
      const soma = d.parcelas.reduce((s, p) => s + p.valor, 0);
      if (Math.abs(soma - d.valor) > 0.01) erro(['parcelas'], 'A soma das parcelas precisa ser igual ao valor do lançamento');
    }
    d.parcelas.forEach((p, i) => {
      const pago = p.baixas.reduce((s, b) => s + b.valor, 0);
      if (pago > p.valor + 0.01) erro(['parcelas', i, 'baixas'], 'O valor pago não pode ser maior que o valor da parcela');
      if (p.perda > 0 && d.tipo !== 'receita') erro(['parcelas', i, 'perda'], 'Só recebimentos podem ser marcados como perda');
      if (pago + p.perda > p.valor + 0.01) erro(['parcelas', i, 'perda'], 'A perda não pode ser maior que o saldo da parcela');
    });
  });

export const zFiltroLancamentos = z.object({
  tipo: z.enum(['despesa', 'receita']).optional(),
  /** Período (sem datas = todos) */
  de: zData.optional(),
  ate: zData.optional(),
  /**
   * Qual data cai no período: vencimento das parcelas (contas a pagar/receber), movimento (vencimento ou
   * baixa: extrato e fluxo de caixa) ou competência do lançamento (DRE)
   */
  campo: z.enum(['vencimento', 'movimento', 'competencia']).default('vencimento'),
});

export type LancamentoEntrada = z.infer<typeof zLancamento>;

/* =========================== Leitura =========================== */

const num = (v: string | number | null | undefined) => Number(v ?? 0);

/** Lançamentos com parcelas, rateio e baixas, no formato que o front usa */
export async function listarLancamentos(trx: Trx, f: z.input<typeof zFiltroLancamentos> & { ids?: string[] }) {
  let q = trx.selectFrom('lancamentos as l').selectAll('l');
  if (f.tipo) q = q.where('l.tipo', '=', f.tipo);
  if (f.ids) q = f.ids.length ? q.where('l.id', 'in', f.ids) : q.where('l.id', 'is', null);
  const campo = f.campo ?? 'vencimento';
  if ((f.de || f.ate) && campo === 'competencia')
    // Recorrente: as ocorrências seguintes têm competência nos meses seguintes (o front distribui), então entra
    // todo recorrente que começou até o fim do período
    q = q.where((eb) =>
      eb.or([
        eb.and([...(f.de ? [eb('l.competencia', '>=', f.de)] : []), ...(f.ate ? [eb('l.competencia', '<=', f.ate)] : [])]),
        eb.and([eb('l.repetir', '=', true), ...(f.ate ? [eb('l.competencia', '<=', f.ate)] : [])]),
      ]),
    );
  else if (f.de || f.ate)
    q = q.where((eb) =>
      eb.or([
        eb.exists(
          eb
            .selectFrom('lancamentoParcelas as p')
            .select('p.id')
            .whereRef('p.lancamentoId', '=', 'l.id')
            .$if(!!f.de, (s) => s.where('p.vencimento', '>=', f.de!))
            .$if(!!f.ate, (s) => s.where('p.vencimento', '<=', f.ate!)),
        ),
        // Movimento: também a baixa (pagamento/recebimento) feita no período
        ...(campo === 'movimento'
          ? [
              eb.exists(
                eb
                  .selectFrom('parcelaBaixas as b')
                  .innerJoin('lancamentoParcelas as p2', 'p2.id', 'b.parcelaId')
                  .select('b.id')
                  .whereRef('p2.lancamentoId', '=', 'l.id')
                  .$if(!!f.de, (s) => s.where('b.data', '>=', f.de!))
                  .$if(!!f.ate, (s) => s.where('b.data', '<=', f.ate!)),
              ),
            ]
          : []),
      ]),
    );
  const lancs = await q.orderBy('l.competencia').orderBy('l.codigo').execute();
  if (!lancs.length) return [];
  const ids = lancs.map((l) => l.id);
  const [rateios, parcelas] = await Promise.all([
    trx.selectFrom('lancamentoRateios').selectAll().where('lancamentoId', 'in', ids).orderBy('ordem').execute(),
    trx.selectFrom('lancamentoParcelas').selectAll().where('lancamentoId', 'in', ids).orderBy('numero').execute(),
  ]);
  const baixas = parcelas.length
    ? await trx.selectFrom('parcelaBaixas').selectAll().where('parcelaId', 'in', parcelas.map((p) => p.id)).orderBy('data').orderBy('codigo').execute()
    : [];

  return lancs.map((l) => {
    const minhas = parcelas
      .filter((p) => p.lancamentoId === l.id)
      .map((p) => {
        const bx = baixas.filter((b) => b.parcelaId === p.id);
        const valor = num(p.valor);
        const pago = bx.reduce((s, b) => s + num(b.valor), 0);
        const quitada = bx.length > 0 && pago >= valor - 0.005;
        return {
          numero: p.numero,
          vencimento: p.vencimento,
          previsao: p.previsao,
          valor,
          agendado: p.agendado,
          forma: p.formaPagamentoId ?? undefined,
          contaPagamentoId: p.contaId ?? undefined,
          descricao: p.descricao ?? undefined,
          observacoes: p.observacoes,
          anexos: p.anexos,
          perda: num(p.perda),
          baixas: bx.map((b) => ({
            id: b.id,
            data: b.data,
            valor: num(b.valor),
            juros: num(b.juros),
            multa: num(b.multa),
            desconto: num(b.desconto),
            contaId: b.contaId,
            forma: b.formaPagamentoId ?? undefined,
          })),
          situacao: (quitada ? 'pago' : bx.length ? 'parcial' : 'aberto') as 'pago' | 'parcial' | 'aberto',
          // Resumo das baixas (compatível com a tela: um pagamento por parcela)
          pago: quitada,
          dataPagamento: bx.at(-1)?.data,
          valorPago: bx.length ? Math.round(pago * 100) / 100 : undefined,
          juros: bx.length ? bx.reduce((s, b) => s + num(b.juros), 0) : undefined,
          multa: bx.length ? bx.reduce((s, b) => s + num(b.multa), 0) : undefined,
          desconto: bx.length ? bx.reduce((s, b) => s + num(b.desconto), 0) : undefined,
        };
      });
    return {
      id: l.id,
      codigo: Number(l.codigo),
      tipo: l.tipo,
      fornecedorId: l.pessoaId ?? '',
      competencia: l.competencia,
      descricao: l.descricao,
      valor: num(l.valor),
      rateio: l.rateio,
      categoriaId: l.categoriaId ?? '',
      centroId: l.centroId ?? '',
      rateios: rateios
        .filter((r) => r.lancamentoId === l.id)
        .map((r) => ({ id: r.id, categoriaId: r.categoriaId, centroId: r.centroId ?? '', valor: num(r.valor) })),
      codigoReferencia: l.codigoReferencia,
      repetir: l.repetir,
      recorrencia: l.recorrencia ?? undefined,
      parcelamento: l.parcelamento,
      intervaloDias: l.intervaloDias,
      formaPagamento: l.formaPagamentoId ?? '',
      contaId: l.contaId ?? '',
      observacoes: l.observacoes,
      anexos: l.anexos,
      origem: l.origem,
      criadaEm: l.criadoEm.toISOString(),
      parcelas: minhas,
      // À vista: o formulário mostra "Pago"/"Agendado" da única parcela
      pago: minhas.length === 1 ? minhas[0].pago : false,
      agendado: minhas.length === 1 ? minhas[0].agendado : false,
    };
  });
}

export async function obterLancamento(trx: Trx, id: string) {
  const [l] = await listarLancamentos(trx, { ids: [id] });
  if (!l) throw naoEncontrado('Lançamento não encontrado');
  return l;
}

/* =========================== Gravação =========================== */

/** Confere se as referências existem (e são da empresa: o RLS só mostra as dela) */
async function conferirReferencias(trx: Trx, d: LancamentoEntrada) {
  const unicos = (l: (string | null | undefined)[]) => [...new Set(l.filter((x): x is string => !!x))];
  const categorias = unicos([d.categoriaId, ...d.rateios.map((r) => r.categoriaId)]);
  const centros = unicos([d.centroId, ...d.rateios.map((r) => r.centroId)]);
  const contas = unicos([d.contaId, ...d.parcelas.flatMap((p) => [p.contaPagamentoId, ...p.baixas.map((b) => b.contaId)])]);
  const formas = unicos([d.formaPagamento, ...d.parcelas.flatMap((p) => [p.forma, ...p.baixas.map((b) => b.forma)])]);

  if (d.fornecedorId && !(await trx.selectFrom('pessoas').select('id').where('id', '=', d.fornecedorId).executeTakeFirst()))
    throw requisicaoInvalida('Cadastro (cliente/fornecedor) não encontrado', { fornecedorId: 'Escolha da lista' });
  if (categorias.length) {
    const achadas = await trx.selectFrom('categoriasFinanceiras').select(['id', 'tipo', 'paiId']).where('id', 'in', categorias).execute();
    for (const id of categorias) {
      const c = achadas.find((x) => x.id === id);
      if (!c) throw requisicaoInvalida('Categoria não encontrada', { categoriaId: 'Escolha a categoria da lista' });
      if (c.tipo !== d.tipo) throw requisicaoInvalida(`A categoria precisa ser de ${d.tipo === 'despesa' ? 'despesa' : 'receita'}`, { categoriaId: 'Escolha outra categoria' });
      if (!c.paiId) throw requisicaoInvalida('Os grupos do 1º nível não recebem lançamentos: escolha uma subcategoria', { categoriaId: 'Escolha uma subcategoria' });
    }
  }
  const conferir = async (tabela: 'centrosCusto' | 'contasFinanceiras' | 'formasPagamento', ids: string[], msg: string, campo: string) => {
    if (!ids.length) return;
    const n = await trx.selectFrom(tabela).select('id').where('id', 'in', ids).execute();
    if (n.length !== ids.length) throw requisicaoInvalida(msg, { [campo]: 'Escolha da lista' });
  };
  const arquivos = unicos([...d.anexos, ...d.parcelas.flatMap((p) => p.anexos)].map((a) => a.arquivoId));
  if (arquivos.length && (await trx.selectFrom('arquivos').select('id').where('id', 'in', arquivos).execute()).length !== arquivos.length)
    throw requisicaoInvalida('Anexo não encontrado: envie o arquivo de novo', { anexos: 'Envie o arquivo de novo' });
  await conferir('centrosCusto', centros, 'Centro de custo não encontrado', 'centroId');
  await conferir('contasFinanceiras', contas, 'Conta financeira não encontrada', 'contaId');
  await conferir('formasPagamento', formas, 'Forma de pagamento não encontrada', 'formaPagamento');
}

async function gravarFilhos(trx: Trx, lancamentoId: string, d: LancamentoEntrada) {
  if (d.rateio && d.rateios.length)
    await trx
      .insertInto('lancamentoRateios')
      .values(d.rateios.map((r, i) => ({ lancamentoId, ordem: i + 1, categoriaId: r.categoriaId!, centroId: r.centroId, valor: r.valor })))
      .execute();
  for (const p of d.parcelas) {
    const { id: parcelaId } = await trx
      .insertInto('lancamentoParcelas')
      .values({
        lancamentoId,
        numero: p.numero,
        vencimento: p.vencimento,
        previsao: p.previsao || p.vencimento,
        valor: p.valor,
        agendado: p.agendado && !p.baixas.length,
        formaPagamentoId: p.forma,
        contaId: p.contaPagamentoId,
        descricao: p.descricao ?? null,
        observacoes: p.observacoes,
        anexos: JSON.stringify(p.anexos),
        perda: p.perda,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    if (p.baixas.length)
      await trx
        .insertInto('parcelaBaixas')
        .values(
          p.baixas.map((b) => ({
            ...(b.id && { id: b.id }),
            parcelaId,
            data: b.data,
            valor: b.valor,
            juros: b.juros,
            multa: b.multa,
            desconto: b.desconto,
            contaId: b.contaId,
            formaPagamentoId: b.forma ?? p.forma ?? d.formaPagamento,
          })),
        )
        .execute();
  }
}

const cabecalho = (d: LancamentoEntrada) => ({
  tipo: d.tipo,
  pessoaId: d.fornecedorId,
  competencia: d.competencia,
  descricao: d.descricao,
  valor: d.valor,
  // Com rateio, a categoria do lançamento é a da 1ª linha (como na tela)
  categoriaId: d.rateio ? (d.rateios[0]?.categoriaId ?? d.categoriaId) : d.categoriaId,
  centroId: d.rateio ? null : d.centroId,
  rateio: d.rateio,
  codigoReferencia: d.codigoReferencia,
  repetir: d.repetir,
  recorrencia: d.repetir && d.recorrencia ? JSON.stringify(d.recorrencia) : null,
  parcelamento: d.parcelamento,
  intervaloDias: d.intervaloDias,
  formaPagamentoId: d.formaPagamento,
  contaId: d.contaId,
  observacoes: d.observacoes,
  anexos: JSON.stringify(d.anexos),
  origem: d.origem,
});

/** Cria (sem id ou com id novo) ou substitui o lançamento inteiro */
export async function salvarLancamento(trx: Trx, idUrl: string | null, d: LancamentoEntrada) {
  await conferirReferencias(trx, d);
  const id = idUrl ?? d.id;
  const existe = id ? await trx.selectFrom('lancamentos').select(['id', 'tipo']).where('id', '=', id).executeTakeFirst() : undefined;
  if (idUrl && !existe) throw naoEncontrado('Lançamento não encontrado');
  if (existe && existe.tipo !== d.tipo) throw requisicaoInvalida('O tipo do lançamento (despesa/receita) não pode ser alterado');
  let lancamentoId: string;
  if (existe) {
    await trx.updateTable('lancamentos').set(cabecalho(d)).where('id', '=', existe.id).execute();
    // Parcelas (com as baixas) e rateio são substituídos pela versão nova
    await trx.deleteFrom('lancamentoParcelas').where('lancamentoId', '=', existe.id).execute();
    await trx.deleteFrom('lancamentoRateios').where('lancamentoId', '=', existe.id).execute();
    lancamentoId = existe.id;
  } else {
    const r = await trx
      .insertInto('lancamentos')
      .values({ ...(id && { id }), ...cabecalho(d) })
      .returning('id')
      .executeTakeFirstOrThrow();
    lancamentoId = r.id;
  }
  await gravarFilhos(trx, lancamentoId, d);
  return obterLancamento(trx, lancamentoId);
}

/** Ids dos arquivos anexados aos lançamentos (no lançamento e nas parcelas) */
export async function arquivosDosLancamentos(trx: Trx, ids: string[]) {
  const doLancamento = await trx.selectFrom('lancamentos').select('anexos').where('id', 'in', ids).execute();
  const dasParcelas = await trx.selectFrom('lancamentoParcelas').select('anexos').where('lancamentoId', 'in', ids).execute();
  return [...doLancamento, ...dasParcelas]
    .flatMap((x) => (Array.isArray(x.anexos) ? (x.anexos as { arquivoId?: string | null }[]) : []))
    .map((a) => a.arquivoId)
    .filter((v): v is string => !!v && UUID.test(v));
}

export async function excluirLancamentos(trx: Trx, ids: string[]) {
  // Estorno: o recebimento no caixa ainda aberto sai junto (caixa já fechado mantém o histórico)
  await trx
    .deleteFrom('caixaMovimentos')
    .where('lancamentoId', 'in', ids)
    .where('sessaoId', 'in', (eb) => eb.selectFrom('caixaSessoes').select('id').where('fechadaEm', 'is', null))
    .execute();
  // "Faturado a prazo" é só informativo: sai junto com a conta a receber, mesmo de caixa fechado
  await trx.deleteFrom('caixaMovimentos').where('lancamentoId', 'in', ids).where('tipo', '=', 'a_prazo').execute();
  const r = await trx.deleteFrom('lancamentos').where('id', 'in', ids).executeTakeFirst();
  return Number(r.numDeletedRows);
}

/* =========================== Saldos das contas =========================== */

export const zSaldos = z.object({ ate: zData });

/**
 * Saldo REALIZADO de cada conta antes de uma data (sem incluí-la): saldo inicial (se começou antes) +
 * recebimentos − pagamentos das baixas (valor + juros + multa − desconto) ± transferências entre contas.
 * Base do extrato e do fluxo de caixa.
 */
export async function saldosAntes(trx: Trx, ate: string) {
  const contas = await trx.selectFrom('contasFinanceiras').select(['id', 'saldoInicial', 'inicioLancamentos']).execute();
  const mov = await trx
    .selectFrom('parcelaBaixas as b')
    .innerJoin('lancamentoParcelas as p', 'p.id', 'b.parcelaId')
    .innerJoin('lancamentos as l', 'l.id', 'p.lancamentoId')
    .select(['b.contaId', 'l.tipo'])
    .select((eb) => eb.fn.sum<string>(sql`b.valor + b.juros + b.multa - b.desconto`).as('total'))
    .where('b.data', '<', ate)
    .groupBy(['b.contaId', 'l.tipo'])
    .execute();
  const transf = await trx.selectFrom('transferencias').select(['contaOrigemId', 'contaDestinoId', 'valor']).where('data', '<', ate).execute();
  return contas.map((c) => {
    const inicial = c.inicioLancamentos < ate ? num(c.saldoInicial) : 0;
    const entra = mov.filter((m) => m.contaId === c.id && m.tipo === 'receita').reduce((s, m) => s + num(m.total), 0);
    const sai = mov.filter((m) => m.contaId === c.id && m.tipo === 'despesa').reduce((s, m) => s + num(m.total), 0);
    const transfere = transf.reduce((s, t) => s + (t.contaDestinoId === c.id ? num(t.valor) : 0) - (t.contaOrigemId === c.id ? num(t.valor) : 0), 0);
    return { contaId: c.id, saldo: Math.round((inicial + entra - sai + transfere) * 100) / 100 };
  });
}
