import { z } from 'zod';
import { sql } from 'kysely';
import type { Trx } from '../../../db/contexto.js';
import { proximoNumero } from '../../../db/contexto.js';
import { conflito, naoEncontrado } from '../../../core/erros.js';
import { zUuid } from '../../../core/http.js';
import { aplicarComissoes } from './comissoes.js';
import { aplicarCustosOs } from '../estoque/custos.js';

/*
 * Ordens de serviço. A API guarda a OS inteira: as colunas com regra ou busca (número, situação, cliente,
 * datas, conta a receber) e o resto em `dados` (itens, campos personalizados, pagamentos, observações…).
 * O cálculo de totais, o estoque e o faturamento continuam no front; a conta a receber vem do caixa.
 */

const SEQUENCIA = 'ordem_servico';
const zData = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data inválida');
const vazioParaNull = (v: unknown) => (v === '' || v === undefined ? null : v);

/** OS como o front manda (campos extras vão para `dados`) */
export const zOrdemServico = z
  .object({
    id: zUuid,
    /** 0 = ainda sem número (a API gera) */
    numero: z.coerce.number().int().min(0).default(0),
    situacao: z.enum(['aberta', 'andamento', 'concluida', 'cancelada']).default('aberta'),
    clienteId: z.preprocess(vazioParaNull, zUuid.nullable()).default(null),
    dataInicio: zData,
    dataConclusao: z.preprocess(vazioParaNull, zData.nullable()).default(null),
    receitaId: z.preprocess(vazioParaNull, zUuid.nullable()).default(null),
  })
  .passthrough();

type OsEntrada = z.infer<typeof zOrdemServico>;

/** Linha do banco → OS do front (as colunas por cima do que está em `dados`) */
type Linha = { id: string; numero: number; situacao: string; clienteId: string | null; dataInicio: string; dataConclusao: string | null; receitaId: string | null; dados: Record<string, unknown> };
const paraOs = (l: Linha) => ({
  ...l.dados,
  id: l.id,
  numero: l.numero,
  situacao: l.situacao,
  clienteId: l.clienteId ?? '',
  dataInicio: l.dataInicio,
  dataConclusao: l.dataConclusao ?? '',
  receitaId: l.receitaId ?? undefined,
});

const colunas = ['id', 'numero', 'situacao', 'clienteId', 'dataInicio', 'dataConclusao', 'receitaId', 'dados'] as const;

export async function listarOrdens(trx: Trx) {
  const linhas = await trx.selectFrom('ordensServico').select(colunas).orderBy('numero', 'desc').execute();
  return linhas.map((l) => paraOs(l as Linha));
}

async function obter(trx: Trx, id: string) {
  const l = await trx.selectFrom('ordensServico').select(colunas).where('id', '=', id).executeTakeFirst();
  if (!l) throw naoEncontrado('Ordem de serviço não encontrada');
  return paraOs(l as Linha);
}

/** Separa as colunas próprias do resto da OS (que vai para `dados`) */
function separar(d: OsEntrada) {
  const { id: _id, numero: _numero, situacao, clienteId, dataInicio, dataConclusao, receitaId, ...resto } = d;
  return { situacao, clienteId, dataInicio, dataConclusao: situacao === 'concluida' ? dataConclusao : null, receitaId, dados: JSON.stringify(resto) };
}

/** Cria (com o próximo número da empresa) ou altera a OS (o número não muda) */
export async function salvarOrdem(trx: Trx, id: string, d: OsEntrada) {
  // A OS pode ser aberta sem itens (guia de entrada, carro no pátio); concluída (faturada) precisa de ao menos um
  const itens = (l: unknown) => (Array.isArray(l) ? l.length : 0);
  if (d.situacao === 'concluida' && !itens(d.servicos) && !itens(d.produtos)) throw conflito('Informe ao menos um serviço ou produto para faturar a ordem de serviço.');
  const atual = await trx.selectFrom('ordensServico').select(['id', 'dados']).where('id', '=', id).executeTakeFirst();
  // Comissão e custo dos itens calculados aqui (o que o front mandar nesses campos é ignorado)
  const concluida = d.situacao === 'concluida';
  const comComissao = await aplicarComissoes(trx, d, concluida, atual?.dados);
  const campos = separar(await aplicarCustosOs(trx, comComissao, concluida, atual?.dados));
  if (atual) {
    await trx.updateTable('ordensServico').set(campos).where('id', '=', id).execute();
  } else {
    const numero = await proximoNumero(trx, SEQUENCIA);
    await trx.insertInto('ordensServico').values({ id, numero, ...campos }).execute();
  }
  return obter(trx, id);
}

/**
 * Exclui a OS. Faturada (concluída) a API recusa: desfature antes. Com pagamento recebido (baixa na conta a
 * receber) também recusa: estorne antes. A conta a receber
 * em aberto e o estoque são desfeitos pelo front antes (mesma ordem de antes).
 */
export async function excluirOrdem(trx: Trx, id: string) {
  const os = await trx.selectFrom('ordensServico').select(['numero', 'receitaId', 'situacao']).where('id', '=', id).executeTakeFirst();
  if (!os) throw naoEncontrado('Ordem de serviço não encontrada');
  if (os.situacao === 'concluida') throw conflito(`A ordem de serviço nº ${os.numero} está faturada e não pode ser excluída. Desfature antes de excluir.`);
  if (os.receitaId) {
    const pago = await trx
      .selectFrom('parcelaBaixas as b')
      .innerJoin('lancamentoParcelas as p', 'p.id', 'b.parcelaId')
      .select('b.id')
      .where('p.lancamentoId', '=', os.receitaId)
      .executeTakeFirst();
    if (pago) throw conflito(`A ordem de serviço nº ${os.numero} tem pagamentos recebidos. Estorne os pagamentos antes de excluir.`);
  }
  await trx.deleteFrom('ordensServico').where('id', '=', id).execute();
}

/**
 * Importa as OS que estavam só no navegador (uma vez): mantém id e número; número já usado ganha um novo.
 * Depois acerta a sequência para continuar do maior número.
 */
export const zImportar = z.object({ ordens: z.array(zOrdemServico).max(5000) });
export async function importarOrdens(trx: Trx, ordens: OsEntrada[]) {
  let importadas = 0;
  for (const o of [...ordens].sort((a, b) => a.numero - b.numero)) {
    if (await trx.selectFrom('ordensServico').select('id').where('id', '=', o.id).executeTakeFirst()) continue;
    const usado = o.numero > 0 && (await trx.selectFrom('ordensServico').select('id').where('numero', '=', o.numero).executeTakeFirst());
    // Conta a receber apagada nesse meio-tempo: a OS entra sem o vínculo
    const receita = o.receitaId ? await trx.selectFrom('lancamentos').select('id').where('id', '=', o.receitaId).executeTakeFirst() : undefined;
    const cliente = o.clienteId ? await trx.selectFrom('pessoas').select('id').where('id', '=', o.clienteId).executeTakeFirst() : undefined;
    const campos = separar({ ...o, receitaId: receita ? o.receitaId : null, clienteId: cliente ? o.clienteId : null });
    if (o.numero > 0 && !usado) {
      await trx.insertInto('ordensServico').values({ id: o.id, numero: o.numero, ...campos }).execute();
      // A sequência continua do maior número importado
      await sql`insert into tenant_sequencias (tenant_id, chave, ultimo) values (app_tenant_id(), ${SEQUENCIA}, ${o.numero})
        on conflict (tenant_id, chave) do update set ultimo = greatest(tenant_sequencias.ultimo, excluded.ultimo)`.execute(trx);
    } else {
      await trx.insertInto('ordensServico').values({ id: o.id, numero: await proximoNumero(trx, SEQUENCIA), ...campos }).execute();
    }
    importadas++;
  }
  return { importadas };
}
