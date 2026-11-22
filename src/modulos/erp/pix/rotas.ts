import { Router } from 'express';
import type { Request } from 'express';
import { z } from 'zod';
import { decifrar } from '../../../core/cifra.js';
import { conflito, naoEncontrado } from '../../../core/erros.js';
import { noTenant, validar, zUuid } from '../../../core/http.js';
import type { Trx } from '../../../db/contexto.js';
import { lerIntegracao, semTabela } from '../integracoes/rotas.js';
import { cancelarPixMercadoPago, consultarPixMercadoPago, criarPixMercadoPago, zConfigMercadoPago } from '../integracoes/mercadopago.js';
import type { SituacaoPix } from '../integracoes/mercadopago.js';

/**
 * /api/pix — cobranças Pix com QR Code da frente de caixa, no provedor instalado na Loja de aplicativos (Mercado Pago).
 * Qualquer usuário que vende usa. A cobrança é gravada antes de ir ao provedor (o id dela é a chave de idempotência
 * lá); a consulta só vai ao provedor enquanto está pendente. As chamadas ao provedor ficam fora das transações.
 */
export const pixRotas = Router();

const PROVEDOR = 'mercadopago';
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
/** Migração 0092 ainda não aplicada (ou a 0091) */
const semTabelaPix = (e: unknown) => semTabela(e) || ((e as { code?: string }).code === '42P01' && /cobrancas_pix/.test(String((e as Error).message)));
const faltaMigracao = () => conflito('O Pix com QR Code ainda não está disponível: falta aplicar a atualização do banco (migrações 0091 e 0092).');
const semIntegracao = () => conflito('Para gerar o QR Code do Pix, instale e ative o Mercado Pago na Loja de aplicativos.');

const COLUNAS = ['id', 'situacao', 'valor', 'copiaCola', 'expiraEm', 'pagoEm', 'referencia', 'idExterno'] as const;
type Cobranca = { id: string; situacao: SituacaoPix; valor: string; copiaCola: string | null; expiraEm: Date | null; pagoEm: Date | null; referencia: string | null; idExterno: string | null };
const paraTela = (c: Cobranca) => ({
  id: c.id,
  situacao: c.situacao,
  valor: Number(c.valor),
  copiaCola: c.copiaCola,
  expiraEm: c.expiraEm ? new Date(c.expiraEm).toISOString() : null,
  pagoEm: c.pagoEm ? new Date(c.pagoEm).toISOString() : null,
  referencia: c.referencia,
});

/** Trata a falta das migrações como aviso claro */
async function comPix<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (semTabelaPix(e)) throw faltaMigracao();
    throw e;
  }
}

/** Token do Mercado Pago da empresa (só com a integração ativa) */
async function tokenAtivo(trx: Trx) {
  const l = await lerIntegracao(trx, PROVEDOR);
  if (!l?.ativo || !l.segredoCifrado) throw semIntegracao();
  const cfg = zConfigMercadoPago.safeParse(l.config);
  if (!cfg.success) throw conflito('Complete a configuração do Mercado Pago na Loja de aplicativos (e-mail do pagador).');
  return { token: decifrar(l.segredoCifrado), cfg: cfg.data };
}

/** Cobrança + o token, para consultar ou cancelar no provedor enquanto está pendente */
async function cobrancaComToken(req: Request, id: string) {
  return noTenant(req, async (trx) => {
    const c = (await trx.selectFrom('cobrancasPix').select(COLUNAS).where('id', '=', id).executeTakeFirst()) as Cobranca | undefined;
    if (!c) throw naoEncontrado('Cobrança Pix não encontrada');
    if (c.situacao !== 'pendente' || !c.idExterno) return { c, token: null };
    const l = await lerIntegracao(trx, PROVEDOR);
    return { c, token: l?.segredoCifrado ? decifrar(l.segredoCifrado) : null };
  });
}

/** Grava a situação nova só se ainda estiver pendente (duas telas consultando ao mesmo tempo não brigam) */
async function atualizar(req: Request, id: string, nova: { situacao: SituacaoPix; pagoEm: string | null }) {
  return noTenant(req, async (trx) => {
    await trx
      .updateTable('cobrancasPix')
      .set({ situacao: nova.situacao, pagoEm: nova.pagoEm })
      .where('id', '=', id)
      .where('situacao', '=', 'pendente')
      .execute();
    return (await trx.selectFrom('cobrancasPix').select(COLUNAS).where('id', '=', id).executeTakeFirstOrThrow()) as Cobranca;
  });
}

const zNova = z.object({
  valor: z.coerce.number().positive('Informe o valor').max(9_999_999).transform(r2),
  /** Documento que cobra (o id da venda do PDV) */
  referencia: z.string().trim().max(64).optional(),
  /** Cliente da venda: o e-mail do cadastro vai como pagador (sem e-mail, vai o padrão da configuração) */
  clienteId: zUuid.optional(),
  /** CPF/CNPJ informado na venda */
  documento: z.string().trim().max(20).optional(),
});

pixRotas.post('/cobrancas', async (req, res) => {
  const d = validar(zNova, req.body);
  const preparo = await comPix(() =>
    noTenant(req, async (trx) => {
      const { token, cfg } = await tokenAtivo(trx);
      const cliente = d.clienteId ? await trx.selectFrom('pessoas').select('emails').where('id', '=', d.clienteId).executeTakeFirst() : undefined;
      const email = cliente?.emails?.find((e) => z.email().safeParse(e).success) ?? cfg.emailPagador;
      const expiraEm = new Date(Date.now() + cfg.validadeMinutos * 60_000);
      const linha = await trx
        .insertInto('cobrancasPix')
        .values({ provedor: PROVEDOR, referencia: d.referencia ?? null, valor: d.valor, descricao: cfg.descricao, expiraEm })
        .returning('id')
        .executeTakeFirstOrThrow();
      return { token, cfg, email, expiraEm, id: linha.id };
    }),
  );
  try {
    const mp = await criarPixMercadoPago(preparo.token, {
      id: preparo.id,
      valor: d.valor,
      descricao: preparo.cfg.descricao,
      email: preparo.email,
      documento: d.documento,
      referencia: d.referencia ?? preparo.id,
      expiraEm: preparo.expiraEm,
    });
    const c = await noTenant(
      req,
      async (trx) =>
        (await trx
          .updateTable('cobrancasPix')
          .set({ idExterno: mp.idExterno, copiaCola: mp.copiaCola, situacao: mp.situacao, ...(mp.expiraEm && { expiraEm: mp.expiraEm }) })
          .where('id', '=', preparo.id)
          .returning(COLUNAS)
          .executeTakeFirstOrThrow()) as Cobranca,
    );
    res.status(201).json(paraTela(c));
  } catch (e) {
    // Não chegou a existir no provedor: a cobrança fica como recusada (o histórico mostra a tentativa)
    await noTenant(req, (trx) => trx.updateTable('cobrancasPix').set({ situacao: 'recusado' }).where('id', '=', preparo.id).where('idExterno', 'is', null).execute()).catch(() => undefined);
    throw e;
  }
});

/** Situação atual: pendente consulta o provedor e grava a mudança (pago, expirado…) */
pixRotas.get('/cobrancas/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const { c, token } = await comPix(() => cobrancaComToken(req, id));
  if (!token || !c.idExterno) return res.json(paraTela(c));
  const mp = await consultarPixMercadoPago(token, c.idExterno);
  if (mp.situacao === c.situacao) return res.json(paraTela(c));
  res.json(paraTela(await atualizar(req, id, mp)));
});

/** Cancela a cobrança pendente no provedor; se ela já foi paga, devolve paga (nunca cancela o que entrou) */
pixRotas.post('/cobrancas/:id/cancelar', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const { c, token } = await comPix(() => cobrancaComToken(req, id));
  if (c.situacao !== 'pendente') return res.json(paraTela(c));
  const mp = token && c.idExterno ? await cancelarPixMercadoPago(token, c.idExterno) : { situacao: 'cancelado' as const, pagoEm: null };
  res.json(paraTela(await atualizar(req, id, mp.situacao === 'pendente' ? { situacao: 'cancelado', pagoEm: null } : mp)));
});
