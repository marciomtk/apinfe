import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { exigirAdministrador } from '../../../core/auth/middleware.js';
import { cifrar, decifrar } from '../../../core/cifra.js';
import { conflito, requisicaoInvalida } from '../../../core/erros.js';
import { noTenant, validar } from '../../../core/http.js';
import type { Trx } from '../../../db/contexto.js';
import { corpoDoLink, criarLink, opcoesSemChave, zConfigInfinitePay } from './infinitepay.js';
import type { ConfigInfinitePay } from './infinitepay.js';
import { contaMercadoPago, zConfigMercadoPago } from './mercadopago.js';
import type { ConfigMercadoPago, ContaMercadoPago } from './mercadopago.js';

/**
 * /api/integracoes — Loja de aplicativos: as integrações que a empresa instalou.
 * Todos leem (a tela mostra o que está instalado); só o administrador instala, altera, testa ou remove.
 * A credencial (chave de API) é gravada cifrada e nunca volta: a tela só sabe se há uma e o final dela.
 */
export const integracoesRotas = Router();

/** Migração 0091 ainda não aplicada no banco: a lista fica vazia e gravar avisa */
export const semTabela = (e: unknown) => (e as { code?: string }).code === '42P01' && /integracoes/.test(String((e as Error).message));
const faltaMigracao = () => conflito('As integrações ainda não estão disponíveis: falta aplicar a atualização do banco (migração 0091).');

/** Integração instalada (a configuração e a credencial cifrada) */
export type LinhaIntegracao = { ativo: boolean; config: Record<string, unknown>; segredoCifrado: string | null };
export const lerIntegracao = (trx: Trx, app: string) =>
  trx.selectFrom('integracoes').select(['ativo', 'config', 'segredoCifrado']).where('app', '=', app).executeTakeFirst() as Promise<LinhaIntegracao | undefined>;
/** Final da credencial salva (para a tela reconhecer qual é), sem nunca devolvê-la */
const finalDoSegredo = (l?: LinhaIntegracao) => {
  if (!l?.segredoCifrado) return null;
  try {
    return decifrar(l.segredoCifrado).slice(-4);
  } catch {
    return null;
  }
};

integracoesRotas.get('/', async (req, res) => {
  try {
    res.json(await noTenant(req, (trx) => trx.selectFrom('integracoes').select(['app', 'ativo']).orderBy('app').execute()));
  } catch (e) {
    if (semTabela(e)) return res.json([]);
    throw e;
  }
});

/* ---------- InfinitePay (Pix e cartão por link de pagamento) ---------- */

const APP = 'infinitepay';

const zEntrada = zConfigInfinitePay.extend({
  ativo: z.boolean().default(true),
  /** Chave nova (vazio = mantém a salva) */
  chave: z
    .string()
    .trim()
    .max(200)
    .default('')
    .refine((v) => !v || /^inchk_\S{4,}$/.test(v), 'A chave de API da InfinitePay começa com inchk_'),
  /** Tira a chave salva */
  removerChave: z.boolean().default(false),
});

type Linha = { ativo: boolean; config: Record<string, unknown>; segredoCifrado: string | null };
const ler = (trx: Trx) => trx.selectFrom('integracoes').select(['ativo', 'config', 'segredoCifrado']).where('app', '=', APP).executeTakeFirst() as Promise<Linha | undefined>;

const PADRAO: ConfigInfinitePay = { handle: '', parcelasSemJuros: 0, descontoPix: 0, validadeMinutos: 0, pagamentoUnico: false, enviarCliente: true, redirectUrl: '' };

/** O que a tela recebe: a configuração, se há chave e o final dela (nunca a chave) */
function paraTela(l?: Linha) {
  const salvo = l ? zConfigInfinitePay.safeParse(l.config) : null;
  let chaveFinal: string | null = null;
  if (l?.segredoCifrado) {
    try {
      chaveFinal = decifrar(l.segredoCifrado).slice(-4);
    } catch {
      chaveFinal = null;
    }
  }
  return { instalada: !!l, ativo: l?.ativo ?? false, ...(salvo?.success ? salvo.data : PADRAO), chaveConfigurada: !!l?.segredoCifrado, chaveFinal };
}

integracoesRotas.get('/infinitepay', async (req, res) => {
  try {
    res.json(await noTenant(req, async (trx) => paraTela(await ler(trx))));
  } catch (e) {
    if (semTabela(e)) return res.json(paraTela());
    throw e;
  }
});

integracoesRotas.put('/infinitepay', exigirAdministrador, async (req, res) => {
  const { ativo, chave, removerChave, ...config } = validar(zEntrada, req.body);
  try {
    res.json(
      await noTenant(req, async (trx) => {
        const atual = await ler(trx);
        const segredo = chave ? cifrar(chave) : removerChave ? null : (atual?.segredoCifrado ?? null);
        const semChave = opcoesSemChave(config);
        if (!segredo && Object.keys(semChave).length) throw requisicaoInvalida('Estas opções do link precisam da chave de API da InfinitePay', semChave);
        const json = JSON.stringify(config);
        await trx
          .insertInto('integracoes')
          .values({ app: APP, ativo, config: json, segredoCifrado: segredo })
          .onConflict((oc) => oc.columns(['tenantId', 'app']).doUpdateSet({ ativo, config: json, segredoCifrado: segredo }))
          .execute();
        return paraTela(await ler(trx));
      }),
    );
  } catch (e) {
    if (semTabela(e)) throw faltaMigracao();
    throw e;
  }
});

/**
 * Link de teste de R$ 1,00 (o mínimo da InfinitePay) com os dados da tela, sem precisar salvar: confere a InfiniteTag,
 * o checkout integrado e a chave (vazia = usa a salva). Com chave, o link vale 1 hora e aceita um pagamento só.
 */
integracoesRotas.post('/infinitepay/testar', exigirAdministrador, async (req, res) => {
  const { chave, removerChave, ativo: _ativo, ...config } = validar(zEntrada, req.body);
  let salvo: Linha | undefined;
  try {
    salvo = await noTenant(req, ler);
  } catch (e) {
    if (!semTabela(e)) throw e;
  }
  const chaveUsada = chave || (!removerChave && salvo?.segredoCifrado ? decifrar(salvo.segredoCifrado) : '');
  const semChave = opcoesSemChave(config);
  if (!chaveUsada && Object.keys(semChave).length) throw requisicaoInvalida('Estas opções do link precisam da chave de API da InfinitePay', semChave);
  const teste: ConfigInfinitePay = chaveUsada ? { ...config, validadeMinutos: 60, pagamentoUnico: true } : config;
  const url = await criarLink(
    chaveUsada || null,
    corpoDoLink(teste, !!chaveUsada, { nsu: `teste-${randomUUID()}`, itens: [{ descricao: 'Teste de integração - Rinocode ERP', centavos: 100, quantidade: 1 }] }),
  );
  res.json({ url, expira: !!chaveUsada });
});

integracoesRotas.delete('/infinitepay', exigirAdministrador, async (req, res) => {
  try {
    await noTenant(req, (trx) => trx.deleteFrom('integracoes').where('app', '=', APP).execute());
  } catch (e) {
    if (semTabela(e)) throw faltaMigracao();
    throw e;
  }
  res.status(204).end();
});

/* ---------- Mercado Pago (Pix com QR Code na frente de caixa) ---------- */

const MP = 'mercadopago';

const zEntradaMp = zConfigMercadoPago
  .extend({
    ativo: z.boolean().default(true),
    /** Access Token novo (vazio = mantém o salvo) */
    token: z
      .string()
      .trim()
      .max(300)
      .default('')
      .refine((v) => !v || /^(APP_USR|TEST)-\S{10,}$/.test(v), 'O Access Token do Mercado Pago começa com APP_USR-'),
  })
  // Sem a forma associada, o PDV não sabe quando gerar o QR Code
  .refine((d) => !!d.formaPagamentoId, { path: ['formaPagamentoId'], message: 'Selecione a forma de pagamento da frente de caixa' });
const zTokenMp = z.object({
  token: z
    .string()
    .trim()
    .max(300)
    .default('')
    .refine((v) => !v || /^(APP_USR|TEST)-\S{10,}$/.test(v), 'O Access Token do Mercado Pago começa com APP_USR-'),
});

const PADRAO_MP: ConfigMercadoPago = { formaPagamentoId: null, validadeMinutos: 30, emailPagador: '', descricao: 'Compra na loja' };

/**
 * O que a tela (e o PDV) recebe: configuração, conta conferida e o final do token (nunca o token).
 * O PDV usa `ativo` e `formaPagamentoId` para saber se a forma Pix gera o QR Code.
 */
function telaMp(l?: LinhaIntegracao) {
  const salvo = l ? zConfigMercadoPago.safeParse(l.config) : null;
  const conta = ((l?.config as { conta?: ContaMercadoPago } | undefined)?.conta ?? null) as ContaMercadoPago | null;
  return { instalada: !!l, ativo: l?.ativo ?? false, ...(salvo?.success ? salvo.data : PADRAO_MP), conta, tokenConfigurado: !!l?.segredoCifrado, tokenFinal: finalDoSegredo(l) };
}

integracoesRotas.get('/mercadopago', async (req, res) => {
  try {
    res.json(await noTenant(req, async (trx) => telaMp(await lerIntegracao(trx, MP))));
  } catch (e) {
    if (semTabela(e)) return res.json(telaMp());
    throw e;
  }
});

integracoesRotas.put('/mercadopago', exigirAdministrador, async (req, res) => {
  const { ativo, token, ...config } = validar(zEntradaMp, req.body);
  // Token novo: confere na conta antes de gravar (fora da transação)
  const conta = token ? await contaMercadoPago(token) : null;
  try {
    res.json(
      await noTenant(req, async (trx) => {
        const atual = await lerIntegracao(trx, MP);
        const segredo = token ? cifrar(token) : (atual?.segredoCifrado ?? null);
        if (!segredo) throw requisicaoInvalida('Informe o Access Token do Mercado Pago', { token: 'Campo obrigatório' });
        if (config.formaPagamentoId) {
          const f = await trx.selectFrom('formasPagamento').select('id').where('id', '=', config.formaPagamentoId).executeTakeFirst();
          if (!f) throw requisicaoInvalida('Forma de pagamento não encontrada', { formaPagamentoId: 'Selecione uma forma de pagamento cadastrada' });
        }
        const json = JSON.stringify({ ...config, conta: conta ?? (atual?.config as { conta?: ContaMercadoPago } | undefined)?.conta ?? null });
        await trx
          .insertInto('integracoes')
          .values({ app: MP, ativo, config: json, segredoCifrado: segredo })
          .onConflict((oc) => oc.columns(['tenantId', 'app']).doUpdateSet({ ativo, config: json, segredoCifrado: segredo }))
          .execute();
        return telaMp(await lerIntegracao(trx, MP));
      }),
    );
  } catch (e) {
    if (semTabela(e)) throw faltaMigracao();
    throw e;
  }
});

/** Confere o Access Token (o digitado ou o salvo) na conta do Mercado Pago, sem gravar */
integracoesRotas.post('/mercadopago/testar', exigirAdministrador, async (req, res) => {
  const { token } = validar(zTokenMp, req.body);
  let salvo: LinhaIntegracao | undefined;
  try {
    salvo = await noTenant(req, (trx) => lerIntegracao(trx, MP));
  } catch (e) {
    if (!semTabela(e)) throw e;
  }
  const usado = token || (salvo?.segredoCifrado ? decifrar(salvo.segredoCifrado) : '');
  if (!usado) throw requisicaoInvalida('Informe o Access Token do Mercado Pago', { token: 'Campo obrigatório' });
  res.json({ conta: await contaMercadoPago(usado) });
});

integracoesRotas.delete('/mercadopago', exigirAdministrador, async (req, res) => {
  try {
    await noTenant(req, (trx) => trx.deleteFrom('integracoes').where('app', '=', MP).execute());
  } catch (e) {
    if (semTabela(e)) throw faltaMigracao();
    throw e;
  }
  res.status(204).end();
});
