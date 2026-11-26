import { z } from 'zod';
import type { Trx } from '../../../db/contexto.js';

/*
 * Configuração de emissão de NFS-e (configuracao_notas.nfse). O regime perante o Simples Nacional (opSimpNac)
 * não fica aqui: vem do cadastro da empresa (regime e MEI), que é a mesma informação da NF-e.
 */

const zDigitos = (max: number) => z.string().trim().max(max).regex(/^\d*$/, 'Só números');
const zPercentual = (max: number) => z.coerce.number().min(0, 'Não pode ser negativo').max(max, `Até ${max.toLocaleString('pt-BR')}%`).nullable().default(null);

export const zConfigNfse = z
  .object({
    /** homologacao = produção restrita (testes, sem valor fiscal) */
    ambiente: z.enum(['homologacao', 'producao']).default('homologacao'),
    /** Série da DPS: até 5 dígitos, de 1 a 89999 (leiaute da produção restrita) */
    serie: z
      .string()
      .trim()
      .regex(/^\d{1,5}$/, 'Informe a série (só números)')
      .refine((s) => Number(s) >= 1 && Number(s) <= 89999, 'Série de 1 a 89999')
      .default('1'),
    /** Número da última DPS em produção (quem já emitia por outro sistema continua a sequência) */
    ultimoNumeroProducao: zDigitos(15).default('0'),
    ultimoNumeroHomologacao: zDigitos(15).default('0'),
    inscricaoMunicipal: z.string().trim().max(15, 'Até 15 caracteres').default(''),
    /** ME/EPP do Simples: 1 = tributos federais e ISS pelo SN; 2 = federais pelo SN e ISS fora; 3 = tudo fora do SN */
    regApTribSN: z.enum(['1', '2', '3']).default('1'),
    /** 0 = nenhum; 1 = cooperativa; 2 = estimativa; 3 = ME municipal; 4 = notário; 5 = autônomo; 6 = sociedade de profissionais; 9 = outros */
    regEspTrib: z.enum(['0', '1', '2', '3', '4', '5', '6', '9']).default('0'),
    /** Serviço padrão das notas (código de tributação nacional, 6 dígitos; municipal, 3; NBS, 9) */
    cTribNac: z.union([z.literal(''), z.string().regex(/^\d{6}$/, 'Escolha o código da lista')]).default(''),
    cTribMun: z.union([z.literal(''), z.string().regex(/^\d{3}$/, 'O código municipal tem 3 números')]).default(''),
    cNBS: z.union([z.literal(''), z.string().regex(/^\d{9}$/, 'O código NBS tem 9 números')]).default(''),
    /** Alíquota do ISS (%): obrigatória para ME/EPP no Simples; não optante em município conveniado deixa em branco */
    aliquotaIss: zPercentual(5),
    /** Percentual aproximado dos tributos (Lei 12.741): ME/EPP informa o do Simples; não optante, os três */
    tributosSimples: zPercentual(99.99),
    tributosFederal: zPercentual(999.99),
    tributosEstadual: zPercentual(999.99),
    tributosMunicipal: zPercentual(999.99),
  })
  .strip();

export type ConfigNfse = z.infer<typeof zConfigNfse>;

export async function lerConfigNfse(trx: Trx): Promise<ConfigNfse | null> {
  const c = await trx.selectFrom('configuracaoNotas').select('nfse').executeTakeFirst();
  if (!c?.nfse) return null;
  const r = zConfigNfse.safeParse(c.nfse);
  return r.success ? r.data : null;
}

/** 1 = não optante; 2 = MEI; 3 = ME/EPP — do cadastro da empresa */
export function opcaoSimples(t: { regime: string | null; optanteMei: boolean }): 1 | 2 | 3 {
  if (t.optanteMei) return 2;
  return t.regime === 'simples' || t.regime === 'simples_excesso' ? 3 : 1;
}

export const ROTULO_SIMPLES = { 1: 'Não optante pelo Simples Nacional', 2: 'Microempreendedor Individual (MEI)', 3: 'Optante pelo Simples Nacional (ME/EPP)' } as const;
