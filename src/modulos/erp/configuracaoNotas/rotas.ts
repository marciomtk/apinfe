import { Router } from 'express';
import { z } from 'zod';
import { exigirAdministrador } from '../../../core/auth/middleware.js';
import { cifrar } from '../../../core/cifra.js';
import { conflito, requisicaoInvalida } from '../../../core/erros.js';
import { noTenant, validar } from '../../../core/http.js';
import type { Trx } from '../../../db/contexto.js';
import { zConfigNfse } from '../nfse/configuracao.js';

/**
 * /api/configuracao-notas — configuração de emissão de NF-e, NFC-e e NFS-e da empresa logada.
 * Todos leem (o PDV confere se falta algo); só o administrador altera. O CSC da NFC-e nunca volta: a resposta
 * diz apenas se ele já foi informado (cscConfigurado).
 */
export const configuracaoNotasRotas = Router();

const zNumero = z.string().trim().max(9).regex(/^\d*$/, 'Só números');
const zNfe = z
  .object({ jaEmitiu: z.boolean().default(false), serie: zNumero.default(''), ultimoNumero: zNumero.default('') })
  .refine((d) => !d.jaEmitiu || (d.serie && d.ultimoNumero), { message: 'Informe a série e o número da última nota', path: ['serie'] })
  .refine((d) => !d.serie || Number(d.serie) <= 889, { message: 'Série de 0 a 889', path: ['serie'] });
const zNfce = z
  .object({
    /** homologacao = testes, sem valor fiscal */
    ambiente: z.enum(['homologacao', 'producao']).default('homologacao'),
    jaEmite: z.boolean().default(false),
    /** CSC: só para o QR Code versão 2 (o 3, padrão, não usa); id e código vão juntos */
    idCsc: z.string().trim().max(20).default(''),
    /** Em branco mantém o CSC já informado */
    csc: z.string().trim().max(60).default(''),
    serie: zNumero.default('1'),
    ultimoNumero: zNumero.default('0'),
  })
  .refine((d) => !d.jaEmite || (d.serie && d.ultimoNumero), { message: 'Informe a série e o número da última nota', path: ['serie'] });

type Nfce = { ambiente?: 'homologacao' | 'producao'; jaEmite: boolean; idCsc: string; serie: string; ultimoNumero: string; ultimoNumeroHomologacao?: string };

async function ler(trx: Trx) {
  const c = await trx.selectFrom('configuracaoNotas').select(['nfe', 'nfce', 'nfceCscCifrado', 'nfse']).executeTakeFirst();
  const nfse = c?.nfse ? zConfigNfse.safeParse(c.nfse) : null;
  return {
    nfse: nfse?.success ? nfse.data : null,
    nfe: (c?.nfe as { jaEmitiu: boolean; serie: string; ultimoNumero: string } | null) ?? null,
    nfce: c?.nfce ? { ambiente: 'homologacao' as const, ...(c.nfce as Nfce), cscConfigurado: !!c.nfceCscCifrado } : null,
  };
}

async function gravar(trx: Trx, valores: { nfe?: string; nfce?: string; nfceCscCifrado?: string; nfse?: string }) {
  await trx
    .insertInto('configuracaoNotas')
    .values(valores)
    .onConflict((oc) => oc.column('tenantId').doUpdateSet(valores))
    .execute();
}

configuracaoNotasRotas.get('/', async (req, res) => {
  res.json(await noTenant(req, ler));
});

configuracaoNotasRotas.put('/nfe', exigirAdministrador, async (req, res) => {
  const d = validar(zNfe, req.body);
  res.json(
    await noTenant(req, async (trx) => {
      await gravar(trx, { nfe: JSON.stringify(d) });
      return ler(trx);
    }),
  );
});

configuracaoNotasRotas.put('/nfce', exigirAdministrador, async (req, res) => {
  const { csc, ...d } = validar(zNfce, req.body);
  res.json(
    await noTenant(req, async (trx) => {
      const atual = await trx.selectFrom('configuracaoNotas').select(['nfceCscCifrado', 'nfce']).executeTakeFirst();
      if (d.idCsc && !csc && !atual?.nfceCscCifrado) throw requisicaoInvalida('Informe o CSC', { csc: 'Campo obrigatório' });
      // A série do PDV online não pode ser a de um PDV instalado (cada um numera a sua)
      const instalado = await trx.selectFrom('pdvsInstalados').select('nome').where('serie', '=', Number(d.serie || 1)).executeTakeFirst();
      if (instalado)
        throw conflito(`A série ${Number(d.serie || 1)} é do PDV instalado "${instalado.nome}". O PDV online precisa de uma série só dele.`, { serie: `Série do PDV "${instalado.nome}"` });
      // O último número de homologação é do sistema (a tela não mexe): mantém o gravado
      const homologacao = (atual?.nfce as Nfce | null)?.ultimoNumeroHomologacao ?? '0';
      await gravar(trx, { nfce: JSON.stringify({ ...d, ultimoNumeroHomologacao: homologacao }), ...(csc ? { nfceCscCifrado: cifrar(csc) } : {}) });
      return ler(trx);
    }),
  );
});

/** NFS-e: o último número da DPS de homologação é do sistema (o painel não mexe): mantém o gravado */
configuracaoNotasRotas.put('/nfse', exigirAdministrador, async (req, res) => {
  const d = validar(zConfigNfse, req.body);
  res.json(
    await noTenant(req, async (trx) => {
      const atual = (await ler(trx)).nfse;
      await gravar(trx, { nfse: JSON.stringify({ ...d, ultimoNumeroHomologacao: atual?.ultimoNumeroHomologacao ?? '0' }) });
      return ler(trx);
    }),
  );
});

/** Importação única do que estava no navegador: só preenche o que a empresa ainda não configurou */
configuracaoNotasRotas.post('/importar', exigirAdministrador, async (req, res) => {
  const b = validar(z.object({ nfe: z.unknown().optional(), nfce: z.unknown().optional() }), req.body);
  res.json(
    await noTenant(req, async (trx) => {
      const atual = await ler(trx);
      const nfe = !atual.nfe && b.nfe ? zNfe.safeParse(b.nfe) : null;
      const nfce = !atual.nfce && b.nfce ? zNfce.safeParse(b.nfce) : null;
      const valores: { nfe?: string; nfce?: string; nfceCscCifrado?: string } = {};
      if (nfe?.success) valores.nfe = JSON.stringify(nfe.data);
      if (nfce?.success && nfce.data.csc) {
        const { csc, ...resto } = nfce.data;
        valores.nfce = JSON.stringify(resto);
        valores.nfceCscCifrado = cifrar(csc);
      }
      if (Object.keys(valores).length) await gravar(trx, valores);
      return ler(trx);
    }),
  );
});
