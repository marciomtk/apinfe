import { z } from 'zod';
import { sql } from 'kysely';
import type { Trx } from '../../../db/contexto.js';
import { enviarEmail } from '../../../core/email/enviar.js';
import { modeloComprovanteVenda } from '../../../core/email/modelos.js';

/*
 * Comprovante da venda do PDV por e-mail ("Venda concluída" → Enviar por e-mail). A venda ainda vive no front:
 * a tela manda o resumo (itens, totais e formas), a API valida, monta o comprovante com o nome da empresa e envia.
 * Não é documento fiscal (a NFC-e tem o seu próprio envio).
 */

const zTextoCurto = (max: number) => z.string().trim().max(max).default('');
const zValor = z.coerce.number().min(0).max(99_999_999);

export const zComprovanteEmail = z.object({
  para: z.string().trim().toLowerCase().email('E-mail inválido').max(200),
  venda: z.object({
    numero: z.coerce.number().int().min(1),
    data: z.string().trim().max(40),
    cliente: zTextoCurto(200),
    documento: zTextoCurto(30),
    vendedor: zTextoCurto(120),
    itens: z
      .array(z.object({ nome: z.string().trim().min(1).max(200), quantidade: z.coerce.number().positive().max(9_999_999), valor: zValor }))
      .min(1)
      .max(500),
    subtotal: zValor,
    desconto: zValor.default(0),
    acrescimo: zValor.default(0),
    total: zValor,
    pagamentos: z.array(z.object({ nome: z.string().trim().min(1).max(120), valor: zValor, parcelas: z.coerce.number().int().min(1).max(99).default(1) })).max(20).default([]),
    troco: zValor.default(0),
    observacao: zTextoCurto(500),
  }),
});

export async function enviarComprovante(trx: Trx, d: z.infer<typeof zComprovanteEmail>) {
  const empresa = await trx.selectFrom('tenants').select(['nome', 'razaoSocial']).where('id', '=', sql<string>`app_tenant_id()`).executeTakeFirst();
  const html = modeloComprovanteVenda({ ...d.venda, empresa: empresa?.nome || empresa?.razaoSocial || '' });
  await enviarEmail({ para: d.para, assunto: `Comprovante da venda nº ${d.venda.numero}${empresa?.nome ? ` · ${empresa.nome}` : ''}`, html });
  return { enviado: true };
}
