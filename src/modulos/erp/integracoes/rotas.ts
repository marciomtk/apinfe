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

/**
 * /api/integracoes — Loja de aplicativos: as integrações que a empresa instalou.
 * Todos leem (a tela mostra o que está instalado); só o administrador instala, altera, testa ou remove.
 * A credencial (chave de API) é gravada cifrada e nunca volta: a tela só sabe se há uma e o final dela.
 */
export const integracoesRotas = Router();

/** Migração 0091 ainda não aplicada no banco: a lista fica vazia e gravar avisa */
const semTabela = (e: unknown) => (e as { code?: string }).code === '42P01' && /integracoes/.test(String((e as Error).message));
const faltaMigracao = () => conflito('As integrações ainda não estão disponíveis: falta aplicar a atualização do banco (migração 0091).');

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
