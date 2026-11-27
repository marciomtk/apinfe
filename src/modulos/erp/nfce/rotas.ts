import { gerarDanfeNfce } from '@rinocode/fiscal';
import { Router, type Request } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import { cnpjValido, cpfValido } from '../../../core/documentos.js';
import { conflito, naoAutenticado, naoEncontrado, requisicaoInvalida } from '../../../core/erros.js';
import { noTenant, validar, zData, zPaginacao, zUuid } from '../../../core/http.js';
import type { Trx } from '../../../db/contexto.js';
import { cancelarNfce, COLUNAS_NFCE, emitirNfce, inutilizarNfce, linhaNfce, transmitirPendentesNfce, type LinhaNfce, type SituacaoNfce } from './emissao.js';
import { ambienteNfce, lerConfigNfce, totalNfce, zDadosNfce } from './montagem.js';

/**
 * /api/nfce — Notas fiscais de consumidor (NFC-e, modelo 65). A nota é um documento próprio: nasce da venda do PDV
 * (POST /da-venda/:vendaId copia itens e pagamentos) ou avulsa (POST /), e enquanto pendente (rascunho ou rejeitada)
 * os itens e pagamentos mudam sem mexer no estoque nem no financeiro — isso é só da venda.
 * POST /:id/emitir numera (série do PDV online), assina e envia; com a SEFAZ fora, emite em contingência off-line e a
 * transmissão em segundo plano envia depois. Autorizada se cancela (POST /:id/cancelar); rejeitada numerada que não
 * será corrigida tem o número inutilizado (POST /:id/inutilizar). O ambiente é o da configuração de NFC-e.
 */
export const nfceRotas = Router();

const nomeAmbiente = (a: number) => (a === 1 ? 'producao' : 'homologacao');

function tenantDe(req: Request) {
  const u = req.usuario;
  if (!u || u.escopo !== 'tenant') throw naoAutenticado();
  return { tenantId: u.tenantId, usuarioId: u.id };
}

const paraNfce = (l: LinhaNfce & { vendaNumero?: number | null }) => ({
  id: l.id,
  codigo: Number(l.codigo),
  vendaId: l.vendaId,
  vendaNumero: l.vendaNumero ?? null,
  pdvInstaladoId: l.pdvInstaladoId,
  ambiente: nomeAmbiente(l.ambiente),
  situacao: l.situacao,
  serie: l.serie,
  numero: l.numero ? Number(l.numero) : null,
  contingencia: l.tpEmis === 9,
  chaveAcesso: l.chaveAcesso,
  clienteId: l.clienteId,
  clienteNome: l.clienteNome,
  documentoConsumidor: l.documentoConsumidor,
  total: Number(l.total),
  dados: zDadosNfce.parse(l.dados ?? {}),
  protocolo: l.protocolo,
  qrCode: l.qrCode,
  urlChave: l.urlChave,
  dataEmissao: l.dataEmissao?.toISOString() ?? null,
  dataAutorizacao: l.dataAutorizacao?.toISOString() ?? null,
  contingenciaEm: l.contingenciaEm?.toISOString() ?? null,
  proximaTentativaEm: l.situacao === 'contingencia' ? (l.proximaTentativaEm?.toISOString() ?? null) : null,
  mensagens: l.mensagens ?? [],
  criadoEm: l.criadoEm.toISOString(),
  atualizadoEm: l.atualizadoEm.toISOString(),
});

const numeroDaVenda = sql<number | null>`(select v.numero from vendas_pdv v where v.id = nfce.venda_id)`.as('vendaNumero');

async function obter(trx: Trx, id: string) {
  const l = await trx.selectFrom('nfce').select([...COLUNAS_NFCE, numeroDaVenda]).where('id', '=', id).executeTakeFirst();
  if (!l) throw naoEncontrado('NFC-e não encontrada');
  return paraNfce(l as unknown as LinhaNfce);
}

/* ---------- Lista paginada ---------- */

const ABAS = ['todos', 'rascunho', 'autorizada', 'contingencia', 'rejeitada', 'cancelada'] as const;
const zFiltro = zPaginacao.extend({
  aba: z.enum(ABAS).default('todos'),
  de: zData.optional(),
  ate: zData.optional(),
  busca: z.string().trim().max(100).optional(),
  /** Sem ele, o ambiente da configuração */
  ambiente: z.enum(['homologacao', 'producao']).optional(),
});
const escapar = (s: string) => `%${s.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
/** Cada aba e as situações que ela mostra ("processando" junto do rascunho; inutilizada junto da cancelada) */
const DA_ABA: Record<Exclude<(typeof ABAS)[number], 'todos'>, SituacaoNfce[]> = {
  rascunho: ['rascunho', 'processando'],
  autorizada: ['autorizada', 'denegada'],
  contingencia: ['contingencia'],
  rejeitada: ['rejeitada'],
  cancelada: ['cancelada', 'inutilizada'],
};

// GET /api/nfce?aba=&de=&ate=&busca=&pagina=1&limite=10
nfceRotas.get('/', async (req, res) => {
  const f = validar(zFiltro, req.query);
  res.json(
    await noTenant(req, async (trx) => {
      const ambiente = f.ambiente ? ambienteNfce(f.ambiente) : ambienteNfce((await lerConfigNfce(trx))?.config.ambiente);
      let base = trx.selectFrom('nfce').where('ambiente', '=', ambiente);
      if (f.de) base = base.where('criadoEm', '>=', sql<Date>`(${f.de}::date)::timestamp at time zone 'America/Sao_Paulo'`);
      if (f.ate) base = base.where('criadoEm', '<', sql<Date>`(${f.ate}::date + 1)::timestamp at time zone 'America/Sao_Paulo'`);
      if (f.busca) {
        const t = escapar(f.busca);
        base = base.where((eb) => eb.or([eb('clienteNome', 'ilike', t), eb(sql<string>`numero::text`, 'ilike', t), eb('chaveAcesso', 'ilike', t), eb('documentoConsumidor', 'ilike', t)]));
      }
      const porSituacao = await base.select(['situacao', sql<string>`count(*)`.as('n'), sql<string>`coalesce(sum(total), 0)`.as('valor')]).groupBy('situacao').execute();
      const conta = (ss: SituacaoNfce[]) => porSituacao.filter((x) => ss.includes(x.situacao)).reduce((t, x) => t + Number(x.n), 0);
      const contagens = {
        todos: porSituacao.reduce((t, x) => t + Number(x.n), 0),
        ...(Object.fromEntries(Object.entries(DA_ABA).map(([aba, ss]) => [aba, conta(ss)])) as Record<keyof typeof DA_ABA, number>),
      };
      const q = f.aba === 'todos' ? base : base.where('situacao', 'in', DA_ABA[f.aba]);
      const linhas = await q
        .select([...COLUNAS_NFCE, numeroDaVenda])
        .orderBy('criadoEm', 'desc')
        .orderBy('codigo', 'desc')
        .limit(f.limite)
        .offset((f.pagina - 1) * f.limite)
        .execute();
      return {
        ambiente: nomeAmbiente(ambiente),
        itens: (linhas as unknown as LinhaNfce[]).map(paraNfce),
        total: f.aba === 'todos' ? contagens.todos : contagens[f.aba],
        pagina: f.pagina,
        limite: f.limite,
        contagens,
        valorAutorizado: Number(porSituacao.find((x) => x.situacao === 'autorizada')?.valor ?? 0),
      };
    }),
  );
});

nfceRotas.get('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  res.json(await noTenant(req, (trx) => obter(trx, id)));
});

/* ---------- Rascunho ---------- */

const zDocumento = z
  .string()
  .trim()
  .default('')
  .transform((v) => v.replace(/\D/g, ''))
  .refine((v) => !v || (v.length === 11 ? cpfValido(v) : v.length === 14 && cnpjValido(v)), 'CPF ou CNPJ inválido');

const zSalvar = z.object({
  id: zUuid.optional(),
  vendaId: zUuid.nullish(),
  clienteId: zUuid.nullish(),
  clienteNome: z.string().trim().max(200).default(''),
  documentoConsumidor: zDocumento,
  dados: zDadosNfce,
});

async function ambienteConfigurado(trx: Trx) {
  return ambienteNfce((await lerConfigNfce(trx))?.config.ambiente);
}

// POST /api/nfce — cria ou altera o rascunho (rejeitada também pode ser corrigida). Itens e pagamentos da nota não
// mexem no estoque nem no financeiro
nfceRotas.post('/', async (req, res) => {
  const d = validar(zSalvar, req.body);
  res.json(
    await noTenant(req, async (trx) => {
      const valores = {
        clienteId: d.clienteId ?? null,
        clienteNome: d.clienteNome,
        documentoConsumidor: d.documentoConsumidor,
        total: totalNfce(d.dados),
        dados: JSON.stringify(d.dados),
      };
      if (d.id) {
        const atual = await trx.selectFrom('nfce').select(['situacao']).where('id', '=', d.id).forUpdate().executeTakeFirst();
        if (atual) {
          if (atual.situacao !== 'rascunho' && atual.situacao !== 'rejeitada')
            throw conflito(atual.situacao === 'processando' ? 'A NFC-e está sendo emitida: aguarde o retorno' : 'NFC-e já emitida não pode ser alterada');
          await trx.updateTable('nfce').set(valores).where('id', '=', d.id).execute();
          return obter(trx, d.id);
        }
      }
      if (d.vendaId) await conferirVendaLivre(trx, d.vendaId);
      const nova = await trx
        .insertInto('nfce')
        .values({ ...(d.id ? { id: d.id } : {}), ...valores, vendaId: d.vendaId ?? null, ambiente: await ambienteConfigurado(trx) })
        .returning('id')
        .executeTakeFirstOrThrow();
      return obter(trx, nova.id);
    }),
  );
});

async function conferirVendaLivre(trx: Trx, vendaId: string) {
  const viva = await trx.selectFrom('nfce').select(['id']).where('vendaId', '=', vendaId).where('situacao', 'not in', ['cancelada', 'inutilizada']).executeTakeFirst();
  if (viva) throw conflito('Esta venda já tem uma NFC-e', { vendaId: 'Venda com NFC-e' });
}

type DadosVenda = {
  itens?: { produtoId: string; gradeId?: string | null; nome: string; quantidade: number; valor: number }[];
  desconto?: number;
  acrescimo?: number;
  pagamentos?: { formaPagamentoId?: string; nome?: string; valor: number }[];
  documento?: string;
  cliente?: string;
  observacao?: string;
};

// POST /api/nfce/da-venda/:vendaId — rascunho com os itens e pagamentos da venda (ou a NFC-e que a venda já tem)
nfceRotas.post('/da-venda/:vendaId', async (req, res) => {
  const vendaId = validar(zUuid, req.params.vendaId);
  res.json(
    await noTenant(req, async (trx) => {
      const viva = await trx.selectFrom('nfce').select(['id']).where('vendaId', '=', vendaId).where('situacao', 'not in', ['cancelada', 'inutilizada']).executeTakeFirst();
      if (viva) return obter(trx, viva.id);
      const v = await trx.selectFrom('vendasPdv').select(['id', 'clienteId', 'dados']).where('id', '=', vendaId).executeTakeFirst();
      if (!v) throw naoEncontrado('Venda não encontrada');
      const vd = (v.dados ?? {}) as DadosVenda;
      const dados = zDadosNfce.parse({
        itens: (vd.itens ?? []).map((i) => ({ produtoId: i.produtoId, gradeId: i.gradeId ?? null, nome: i.nome, quantidade: i.quantidade, valor: i.valor })),
        desconto: vd.desconto ?? 0,
        acrescimo: vd.acrescimo ?? 0,
        pagamentos: (vd.pagamentos ?? []).map((p) => ({ formaPagamentoId: p.formaPagamentoId ?? null, nome: p.nome ?? '', valor: p.valor })),
        observacao: vd.observacao ?? '',
      });
      const doc = (vd.documento ?? '').replace(/\D/g, '');
      const documentoConsumidor = (doc.length === 11 && cpfValido(doc)) || (doc.length === 14 && cnpjValido(doc)) ? doc : '';
      const nova = await trx
        .insertInto('nfce')
        .values({
          vendaId,
          clienteId: v.clienteId,
          clienteNome: vd.cliente ?? '',
          documentoConsumidor,
          total: totalNfce(dados),
          dados: JSON.stringify(dados),
          ambiente: await ambienteConfigurado(trx),
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      return obter(trx, nova.id);
    }),
  );
});

// DELETE /api/nfce/:id — só rascunho (ou rejeitada) ainda sem número; com número, inutilize
nfceRotas.delete('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  await noTenant(req, async (trx) => {
    const l = await linhaNfce(trx, id, true);
    if (l.situacao !== 'rascunho' && l.situacao !== 'rejeitada')
      throw conflito(l.situacao === 'processando' ? 'A NFC-e está sendo emitida: aguarde o retorno' : 'NFC-e emitida não pode ser excluída: cancele a nota');
    if (l.numero) throw conflito(`A NFC-e já usou o número ${l.numero} da série ${l.serie}: corrija e emita de novo, ou inutilize o número`);
    await trx.deleteFrom('nfce').where('id', '=', id).execute();
  });
  res.status(204).end();
});

/* ---------- Emissão, cancelamento, inutilização ---------- */

// POST /api/nfce/:id/emitir → a NFC-e (autorizada, rejeitada ou em contingência)
nfceRotas.post('/:id/emitir', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const { tenantId, usuarioId } = tenantDe(req);
  await emitirNfce(tenantId, usuarioId, id);
  res.json(await noTenant(req, (trx) => obter(trx, id)));
});

const zJustificativa = z.object({
  justificativa: z.string().trim().min(15, 'Escreva a justificativa (de 15 a 255 caracteres)').max(255, 'Até 255 caracteres'),
});

// POST /api/nfce/:id/cancelar { justificativa } — autorizada (prazo da UF: em geral 30 minutos)
nfceRotas.post('/:id/cancelar', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const { justificativa } = validar(zJustificativa, req.body);
  const { tenantId, usuarioId } = tenantDe(req);
  await cancelarNfce(tenantId, usuarioId, id, justificativa);
  res.json(await noTenant(req, (trx) => obter(trx, id)));
});

// POST /api/nfce/:id/inutilizar { justificativa } — número de uma NFC-e rejeitada que não será usado
nfceRotas.post('/:id/inutilizar', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const { justificativa } = validar(zJustificativa, req.body);
  const { tenantId, usuarioId } = tenantDe(req);
  await inutilizarNfce(tenantId, usuarioId, id, justificativa);
  res.json(await noTenant(req, (trx) => obter(trx, id)));
});

// POST /api/nfce/transmitir-pendentes — transmite agora as que estão em contingência (o segundo plano faz a cada minuto)
nfceRotas.post('/transmitir-pendentes', async (req, res) => {
  const { tenantId } = tenantDe(req);
  // Vencidas ou não: o usuário pediu agora
  await noTenant(req, (trx) =>
    trx.updateTable('nfce').set({ proximaTentativaEm: sql<Date>`now()` }).where('situacao', '=', 'contingencia').execute(),
  );
  res.json({ tratadas: await transmitirPendentesNfce(tenantId) });
});

/* ---------- XML e DANFE ---------- */

// GET /api/nfce/:id/xml — o XML autorizado (nfeProc) ou o da última NFC-e assinada
nfceRotas.get('/:id/xml', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const l = await noTenant(req, (trx) => linhaNfce(trx, id));
  const xml = l.xmlAutorizado ?? l.xml;
  if (!xml) throw naoEncontrado('Esta NFC-e ainda não foi emitida: não há XML');
  res.setHeader('Content-Disposition', `attachment; filename="NFCe-${l.chaveAcesso ?? l.id}.xml"`);
  res.type('application/xml').send(xml);
});

// GET /api/nfce/:id/danfe — DANFE NFC-e (cupom de 80 mm, em PDF) da autorizada ou da emitida em contingência
nfceRotas.get('/:id/danfe', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const l = await noTenant(req, (trx) => linhaNfce(trx, id));
  const xml = l.xmlAutorizado ?? (l.situacao === 'contingencia' || l.situacao === 'cancelada' ? l.xml : null);
  if (!xml) throw requisicaoInvalida('O DANFE existe só para NFC-e autorizada ou emitida em contingência');
  const pdf = await gerarDanfeNfce(xml, { cancelada: l.situacao === 'cancelada' });
  res.setHeader('Content-Disposition', `inline; filename="DANFE-NFCe-${l.numero ?? l.id}.pdf"`);
  res.type('application/pdf').send(Buffer.from(pdf));
});
