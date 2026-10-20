import { z } from 'zod';
import type { Trx } from '../../../db/contexto.js';
import { cifrar, decifrar } from '../../../core/cifra.js';
import { requisicaoInvalida } from '../../../core/erros.js';
import { testarIa } from '../../../core/ia.js';
import type { ConfigIa } from '../../../core/ia.js';

/**
 * Modelos sempre oferecidos: os apelidos que o Google mantém apontando para a versão atual (não ficam obsoletos).
 * Com a chave salva, a tela também lista os modelos que ela pode usar (GET /plataforma/ia/modelos).
 */
export const MODELOS_GEMINI = ['gemini-flash-latest', 'gemini-flash-lite-latest', 'gemini-pro-latest'];

export const zIa = z.object({
  provedor: z.literal('gemini', { error: 'Provedor inválido' }),
  modelo: z
    .string()
    .trim()
    .min(1, 'Informe o modelo')
    .max(80)
    .regex(/^[a-z0-9.\-]+$/i, 'Modelo inválido'),
  /** Vazio = mantém a chave salva (troca só o modelo) */
  chave: z.string().trim().max(200).optional().default(''),
});

export async function statusIa(trx: Trx) {
  const c = await trx.selectFrom('integracaoIa').select(['provedor', 'modelo', 'chaveFinal', 'atualizadoEm']).executeTakeFirst();
  return c ? { configurado: true as const, provedor: c.provedor, modelo: c.modelo, chaveFinal: c.chaveFinal, atualizadoEm: c.atualizadoEm, modelos: MODELOS_GEMINI } : { configurado: false as const, modelos: MODELOS_GEMINI };
}

/** Configuração com a chave aberta (só em memória, para chamar o provedor) */
export async function configIa(trx: Trx): Promise<ConfigIa | null> {
  const c = await trx.selectFrom('integracaoIa').select(['provedor', 'modelo', 'chaveCifrada']).executeTakeFirst();
  return c ? { provedor: c.provedor, modelo: c.modelo, chave: decifrar(c.chaveCifrada) } : null;
}

async function logIa(trx: Trx, usuarioId: string, acao: 'alteracao' | 'exclusao', depois?: Record<string, unknown>) {
  const u = await trx.selectFrom('usuariosPlataforma').select(['nome', 'usuario']).where('id', '=', usuarioId).executeTakeFirst();
  await trx
    .insertInto('logs')
    .values({
      escopo: 'plataforma',
      tenantId: null,
      usuarioId,
      usuarioNome: u?.nome ?? '',
      usuarioLogin: u?.usuario ?? '',
      acao,
      entidade: 'integracao_ia',
      registroId: '1',
      registroDescricao: 'Integração com IA',
      depois: depois && JSON.stringify(depois),
    })
    .execute();
}

/** Salva (testando antes com o provedor: chave errada não é gravada) */
export async function salvarIa(trx: Trx, usuarioId: string, d: z.infer<typeof zIa>) {
  const atual = await trx.selectFrom('integracaoIa').select(['chaveCifrada']).executeTakeFirst();
  if (!d.chave && !atual) throw requisicaoInvalida('Informe a chave da API', { chave: 'Campo obrigatório' });
  const chave = d.chave || decifrar(atual!.chaveCifrada);
  await testarIa({ provedor: d.provedor, modelo: d.modelo, chave });
  const valores = { provedor: d.provedor, modelo: d.modelo, chaveCifrada: cifrar(chave), chaveFinal: chave.slice(-4), atualizadoEm: new Date(), atualizadoPor: usuarioId };
  await trx
    .insertInto('integracaoIa')
    .values({ id: 1, ...valores })
    .onConflict((oc) => oc.column('id').doUpdateSet(valores))
    .execute();
  await logIa(trx, usuarioId, 'alteracao', { provedor: d.provedor, modelo: d.modelo, ...(d.chave && { chave: 'alterada' }) });
  return statusIa(trx);
}

export async function excluirIa(trx: Trx, usuarioId: string) {
  await trx.deleteFrom('integracaoIa').execute();
  await logIa(trx, usuarioId, 'exclusao');
}
