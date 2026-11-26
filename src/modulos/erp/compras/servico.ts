import { z } from 'zod';
import { sql } from 'kysely';
import type { Trx } from '../../../db/contexto.js';
import { proximoNumero } from '../../../db/contexto.js';
import { conflito, naoEncontrado } from '../../../core/erros.js';
import { zUuid } from '../../../core/http.js';
import { desfazerDocumento, lancarCompra, temExtrato } from '../estoque/extrato.js';

/*
 * Compras (cotação, pedido e compra). Como a OS: a API guarda a compra inteira — colunas com regra, busca ou
 * ordenação (número, tipo de movimento, fornecedor, NF/chave, datas, total, conta a pagar) e o resto em `dados`
 * (itens, transporte, observações…). O estoque (entrada, custo médio e custo da última compra) é lançado aqui, na
 * mesma transação que grava ou exclui a compra (estoque/extrato.ts); totais e a conta a pagar continuam no front.
 */

const SEQUENCIA = 'compra';
const zData = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data inválida');
const vazioParaNull = (v: unknown) => (v === '' || v === undefined ? null : v);
const MOVIMENTOS = ['cotacao', 'pedido', 'compra'] as const;

/** Compra como o front manda (campos extras vão para `dados`) */
export const zCompra = z
  .object({
    id: zUuid,
    /** 0 = ainda sem número (a API gera) */
    numero: z.coerce.number().int().min(0).default(0),
    movimento: z.enum(MOVIMENTOS).catch('compra'),
    tipoCompra: z.string().max(20).default('produtos'),
    fornecedorId: z.preprocess(vazioParaNull, zUuid.nullable()).default(null),
    fornecedorNome: z.string().max(200).default(''),
    nf: z.preprocess((v) => v ?? '', z.string().max(20)),
    referencia: z.preprocess((v) => v ?? '', z.string().max(100)),
    chaveNfe: z.preprocess(vazioParaNull, z.string().regex(/^\d{44}$/, 'Chave inválida').nullable()).default(null),
    dataCompra: zData,
    dataRecebimento: z.preprocess(vazioParaNull, zData.nullable()).default(null),
    /** Total da compra (calculado no front; para listar e ordenar) */
    total: z.coerce.number().min(0).default(0),
    despesaId: z.preprocess(vazioParaNull, zUuid.nullable()).default(null),
    /** Só na importação do navegador: quando foi lançada */
    criadaEm: z.string().optional(),
  })
  .passthrough();
type CompraEntrada = z.infer<typeof zCompra>;

const colunas = [
  'id', 'numero', 'movimento', 'tipoCompra', 'fornecedorId', 'fornecedorNome', 'nf', 'referencia', 'chaveNfe', 'dataCompra', 'dataRecebimento', 'total', 'despesaId', 'lancadaEm', 'dados',
] as const;
type Linha = {
  id: string; numero: number; movimento: string; tipoCompra: string; fornecedorId: string | null; fornecedorNome: string; nf: string; referencia: string;
  chaveNfe: string | null; dataCompra: string; dataRecebimento: string | null; total: string; despesaId: string | null; lancadaEm: Date; dados: Record<string, unknown>;
};

/** Linha do banco → compra do front (as colunas por cima do que está em `dados`) */
const paraCompra = (l: Linha) => ({
  ...l.dados,
  id: l.id,
  numero: l.numero,
  movimento: l.movimento,
  tipoCompra: l.tipoCompra,
  fornecedorId: l.fornecedorId ?? '',
  fornecedorNome: l.fornecedorNome,
  nf: l.nf || undefined,
  referencia: l.referencia,
  chaveNfe: l.chaveNfe ?? undefined,
  dataCompra: l.dataCompra,
  dataRecebimento: l.dataRecebimento ?? '',
  despesaId: l.despesaId ?? undefined,
  criadaEm: l.lancadaEm.toISOString(),
});

/** Separa as colunas próprias do resto da compra (que vai para `dados`) */
function separar(d: CompraEntrada) {
  const { id: _id, numero: _numero, criadaEm: _criada, movimento, tipoCompra, fornecedorId, fornecedorNome, nf, referencia, chaveNfe, dataCompra, dataRecebimento, total, despesaId, ...resto } = d;
  return { movimento, tipoCompra, fornecedorId, fornecedorNome, nf, referencia, chaveNfe, dataCompra, dataRecebimento, total, despesaId, dados: JSON.stringify(resto) };
}

/* ---------- Listagem ---------- */

export const zFiltroCompras = z.object({
  pagina: z.coerce.number().int().min(1).default(1),
  limite: z.coerce.number().int().min(1).max(200).default(50),
  aba: z.enum(['todos', ...MOVIMENTOS]).default('todos'),
  /** Período pelo dia em que a compra foi lançada no sistema (horário de Brasília) */
  de: zData.optional(),
  ate: zData.optional(),
  busca: z.string().max(100).optional(),
  tipos: z.preprocess((v) => (typeof v === 'string' ? v.split(',').filter(Boolean) : v), z.array(z.string()).optional()),
  ordem: z.enum(['numero', 'compra', 'previsao', 'nf', 'fornecedor', 'tipo', 'valor']).default('numero'),
  direcao: z.enum(['asc', 'desc']).default('desc'),
});
type FiltroCompras = z.infer<typeof zFiltroCompras>;

const diaLancamento = sql`(lancada_em at time zone 'America/Sao_Paulo')::date`;

function filtrar(trx: Trx, f: FiltroCompras) {
  let q = trx.selectFrom('compras');
  if (f.de) q = q.where(diaLancamento, '>=', f.de);
  if (f.ate) q = q.where(diaLancamento, '<=', f.ate);
  if (f.tipos?.length) q = q.where('tipoCompra', 'in', f.tipos);
  const busca = f.busca?.trim().toLowerCase();
  if (busca) {
    const t = `%${busca}%`;
    q = q.where((eb) => eb.or([eb(sql`numero::text`, 'like', t), eb(sql`lower(fornecedor_nome)`, 'like', t), eb(sql`lower(referencia)`, 'like', t), eb(sql`lower(nf)`, 'like', t)]));
  }
  return q;
}

export async function listarComprasPagina(trx: Trx, f: FiltroCompras) {
  const base = filtrar(trx, f);
  const c = await base
    .select((eb) => [eb.fn.countAll<string>().as('todos'), ...MOVIMENTOS.map((m) => sql<string>`count(*) filter (where movimento = ${m})`.as(m))])
    .executeTakeFirstOrThrow();
  const contagens = Object.fromEntries(Object.entries(c).map(([k, v]) => [k, Number(v)])) as Record<'todos' | (typeof MOVIMENTOS)[number], number>;
  const consulta = f.aba === 'todos' ? base : base.where('movimento', '=', f.aba);
  const coluna = {
    numero: sql`numero`,
    compra: sql`data_recebimento`,
    previsao: sql`data_compra`,
    nf: sql`lower(coalesce(nullif(nf, ''), referencia))`,
    fornecedor: sql`lower(fornecedor_nome)`,
    tipo: sql`tipo_compra`,
    valor: sql`total`,
  }[f.ordem];
  const linhas = await consulta
    .select(colunas)
    .orderBy(f.direcao === 'asc' ? sql`${coluna} asc nulls last` : sql`${coluna} desc nulls last`)
    .orderBy('numero', 'desc')
    .limit(f.limite)
    .offset((f.pagina - 1) * f.limite)
    .execute();
  return { itens: linhas.map((l) => paraCompra(l as unknown as Linha)), total: contagens[f.aba], pagina: f.pagina, limite: f.limite, contagens };
}

export async function obterCompra(trx: Trx, id: string) {
  const l = await trx.selectFrom('compras').select(colunas).where('id', '=', id).executeTakeFirst();
  if (!l) throw naoEncontrado('Compra não encontrada');
  return paraCompra(l as unknown as Linha);
}

/** Chaves das NF-e que já viraram compra (Monitor de NF-e e a importação, que não deixa importar de novo) */
export async function chavesImportadas(trx: Trx) {
  const l = await trx.selectFrom('compras').select('chaveNfe').where('chaveNfe', 'is not', null).execute();
  return l.map((x) => x.chaveNfe!);
}

/* ---------- Gravação ---------- */

async function conferirChave(trx: Trx, id: string, chave: string | null) {
  if (!chave) return;
  const outra = await trx.selectFrom('compras').select('numero').where('chaveNfe', '=', chave).where('id', '<>', id).executeTakeFirst();
  if (outra) throw conflito(`Esta Nota Fiscal já foi importada na compra nº ${outra.numero}`);
}

/** A compra movimenta estoque (o front mostra; a regra item a item é a de compra_efeitos, no banco) */
const movimentaEstoque = (d: CompraEntrada) => d.movimento === 'compra' && d.tipoCompra === 'produtos' && Array.isArray(d.itens) && d.itens.length > 0;

/**
 * Cria (com o próximo número da empresa) ou altera a compra (o número não muda). Com o extrato (0097), o estoque vai
 * junto: entra o que a compra põe agora e sai o que ela tinha posto antes (só a diferença), com o custo médio e o
 * custo da última compra. A resposta traz os saldos novos (`saldos`) para a tela.
 */
export async function salvarCompra(trx: Trx, id: string, d: CompraEntrada) {
  await conferirChave(trx, id, d.chaveNfe);
  const extrato = await temExtrato(trx);
  const compra = extrato ? { ...d, estoqueLancado: movimentaEstoque(d) } : d;
  const campos = separar(compra);
  const atual = await trx.selectFrom('compras').select(['id', 'numero']).where('id', '=', id).executeTakeFirst();
  let numero = atual?.numero;
  if (atual) await trx.updateTable('compras').set(campos).where('id', '=', id).execute();
  else {
    numero = await proximoNumero(trx, SEQUENCIA);
    await trx.insertInto('compras').values({ id, numero, ...campos }).execute();
  }
  const saldos = extrato ? await lancarCompra(trx, id, numero!, compra) : undefined;
  return { ...(await obterCompra(trx, id)), ...(saldos && { saldos }) };
}

/**
 * Exclui a compra. Com pagamento na conta a pagar (baixa) a API recusa: estorne antes. A conta a pagar em aberto é
 * desfeita pelo front antes (como na OS); o estoque que a compra lançou volta aqui, na mesma transação (com o
 * extrato). Devolve os saldos novos.
 */
export async function excluirCompra(trx: Trx, id: string) {
  const c = await trx.selectFrom('compras').select(['numero', 'despesaId']).where('id', '=', id).executeTakeFirst();
  if (!c) throw naoEncontrado('Compra não encontrada');
  if (c.despesaId) {
    const pago = await trx
      .selectFrom('parcelaBaixas as b')
      .innerJoin('lancamentoParcelas as p', 'p.id', 'b.parcelaId')
      .select('b.id')
      .where('p.lancamentoId', '=', c.despesaId)
      .executeTakeFirst();
    if (pago) throw conflito(`A compra nº ${c.numero} tem pagamentos no Contas a pagar. Estorne os pagamentos antes de excluir.`);
  }
  const saldos = (await temExtrato(trx)) ? await desfazerDocumento(trx, 'compra', id) : [];
  await trx.deleteFrom('compras').where('id', '=', id).execute();
  return { saldos };
}

/**
 * Importa as compras que estavam só no navegador (uma vez): mantém id, número e a data de lançamento; número já
 * usado ganha um novo; NF-e já importada fica de fora. Depois acerta a sequência para continuar do maior número.
 */
export const zImportarCompras = z.object({ compras: z.array(z.unknown()).max(5000) });
export async function importarCompras(trx: Trx, brutas: unknown[]) {
  // Uma a uma: a compra antiga com algum campo inválido fica de fora sem impedir as outras
  const validas = brutas.flatMap((b) => {
    const r = zCompra.safeParse(b);
    return r.success ? [r.data] : [];
  });
  const invalidas = brutas.length - validas.length;
  const extrato = await temExtrato(trx);
  let importadas = 0;
  for (const c of validas.sort((a, b) => a.numero - b.numero)) {
    if (await trx.selectFrom('compras').select('id').where('id', '=', c.id).executeTakeFirst()) continue;
    if (c.chaveNfe && (await trx.selectFrom('compras').select('id').where('chaveNfe', '=', c.chaveNfe).executeTakeFirst())) continue;
    const usado = c.numero > 0 && (await trx.selectFrom('compras').select('id').where('numero', '=', c.numero).executeTakeFirst());
    // Fornecedor ou conta a pagar apagados nesse meio-tempo: entra sem o vínculo
    const fornecedor = c.fornecedorId ? await trx.selectFrom('pessoas').select('id').where('id', '=', c.fornecedorId).executeTakeFirst() : undefined;
    const despesa = c.despesaId ? await trx.selectFrom('lancamentos').select('id').where('id', '=', c.despesaId).executeTakeFirst() : undefined;
    const campos = separar({ ...c, fornecedorId: fornecedor ? c.fornecedorId : null, despesaId: despesa ? c.despesaId : null });
    const lancadaEm = c.criadaEm && !Number.isNaN(Date.parse(c.criadaEm)) ? new Date(c.criadaEm) : undefined;
    let numero = c.numero;
    if (c.numero > 0 && !usado) {
      await trx.insertInto('compras').values({ id: c.id, numero: c.numero, ...campos, ...(lancadaEm && { lancadaEm }) }).execute();
      await sql`insert into tenant_sequencias (tenant_id, chave, ultimo) values (app_tenant_id(), ${SEQUENCIA}, ${c.numero})
        on conflict (tenant_id, chave) do update set ultimo = greatest(tenant_sequencias.ultimo, excluded.ultimo)`.execute(trx);
    } else {
      numero = await proximoNumero(trx, SEQUENCIA);
      await trx.insertInto('compras').values({ id: c.id, numero, ...campos, ...(lancadaEm && { lancadaEm }) }).execute();
    }
    // O estoque desta compra já foi lançado pelo navegador na época: o extrato só registra (o saldo não muda)
    if (extrato && c.estoqueLancado === true) await lancarCompra(trx, c.id, numero, c, false);
    importadas++;
  }
  return { importadas, invalidas };
}
