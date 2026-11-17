import { Router } from 'express';
import { z } from 'zod';
import type { Trx } from '../../../db/contexto.js';
import { proximoNumero } from '../../../db/contexto.js';
import { naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { noTenant, validar, zUuid } from '../../../core/http.js';

/*
 * /api/orcamentos-servico — orçamentos de serviço. Réplica da OS (a API guarda o orçamento inteiro: colunas com
 * regra ou busca e o resto em `dados`), sem faturamento nem estoque. Converter em OS é do front: abre a OS já
 * preenchida e, ao gravá-la, salva o orçamento como "convertido" com o osId.
 */
export const orcamentosServicoRotas = Router();

const SEQUENCIA = 'orcamento_servico';
const zData = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Data inválida');
const vazioParaNull = (v: unknown) => (v === '' || v === undefined ? null : v);

/** Orçamento como o front manda (campos extras vão para `dados`) */
const zOrcamento = z
  .object({
    id: zUuid,
    numero: z.coerce.number().int().min(0).default(0),
    situacao: z.enum(['aberto', 'aprovado', 'recusado', 'convertido']).default('aberto'),
    clienteId: z.preprocess(vazioParaNull, zUuid.nullable()).default(null),
    /** Data do orçamento (dataInicio, como na OS) e validade (dataPrevista) */
    dataInicio: zData,
    dataPrevista: z.preprocess(vazioParaNull, zData.nullable()).default(null),
    osId: z.preprocess(vazioParaNull, zUuid.nullable()).default(null),
  })
  .passthrough();
type Entrada = z.infer<typeof zOrcamento>;

type Linha = { id: string; numero: number; situacao: string; clienteId: string | null; data: string; validade: string | null; osId: string | null; dados: Record<string, unknown> };
const paraOrcamento = (l: Linha) => ({
  ...l.dados,
  id: l.id,
  numero: l.numero,
  situacao: l.situacao,
  clienteId: l.clienteId ?? '',
  dataInicio: l.data,
  dataPrevista: l.validade ?? '',
  osId: l.osId ?? undefined,
});
const colunas = ['id', 'numero', 'situacao', 'clienteId', 'data', 'validade', 'osId', 'dados'] as const;

async function obter(trx: Trx, id: string) {
  const l = await trx.selectFrom('orcamentosServico').select(colunas).where('id', '=', id).executeTakeFirst();
  if (!l) throw naoEncontrado('Orçamento não encontrado');
  return paraOrcamento(l as Linha);
}

/** Cria (com o próximo número da empresa) ou altera o orçamento (o número não muda) */
async function salvar(trx: Trx, id: string, d: Entrada) {
  // Os itens não têm comissão nem baixa: o que vier nesses campos é descartado
  const { id: _id, numero: _numero, situacao, clienteId, dataInicio, dataPrevista, osId, estoqueBaixado: _e, receitaId: _r, pagamentos: _p, ...resto } = d as Entrada & Record<string, unknown>;
  if (situacao === 'convertido' && !osId) throw requisicaoInvalida('Orçamento convertido precisa da ordem de serviço gerada', { osId: 'Informe a OS' });
  if (osId && !(await trx.selectFrom('ordensServico').select('id').where('id', '=', osId).executeTakeFirst())) throw naoEncontrado('Ordem de serviço não encontrada');
  const campos = { situacao, clienteId, data: dataInicio, validade: dataPrevista, osId, dados: JSON.stringify(resto) };
  const atual = await trx.selectFrom('orcamentosServico').select('id').where('id', '=', id).executeTakeFirst();
  if (atual) await trx.updateTable('orcamentosServico').set(campos).where('id', '=', id).execute();
  else await trx.insertInto('orcamentosServico').values({ id, numero: await proximoNumero(trx, SEQUENCIA), ...campos }).execute();
  return obter(trx, id);
}

// GET /api/orcamentos-servico → todos os orçamentos (mais recentes primeiro), com o número da OS gerada
orcamentosServicoRotas.get('/', async (req, res) => {
  const linhas = await noTenant(req, (trx) =>
    trx
      .selectFrom('orcamentosServico as o')
      .leftJoin('ordensServico as s', 's.id', 'o.osId')
      .select(['o.id', 'o.numero', 'o.situacao', 'o.clienteId', 'o.data', 'o.validade', 'o.osId', 'o.dados', 's.numero as osNumero'])
      .orderBy('o.numero', 'desc')
      .execute(),
  );
  res.json(linhas.map((l) => ({ ...paraOrcamento(l as Linha), osNumero: l.osNumero ?? undefined })));
});

// PUT /api/orcamentos-servico/:id → cria (a API gera o número) ou altera
orcamentosServicoRotas.put('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const d = validar(zOrcamento, { ...req.body, id });
  res.json(await noTenant(req, (trx) => salvar(trx, id, d)));
});

// DELETE /api/orcamentos-servico/:id → exclui (a OS gerada continua)
orcamentosServicoRotas.delete('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  await noTenant(req, async (trx) => {
    const r = await trx.deleteFrom('orcamentosServico').where('id', '=', id).executeTakeFirst();
    if (!Number(r.numDeletedRows)) throw naoEncontrado('Orçamento não encontrado');
  });
  res.status(204).end();
});
