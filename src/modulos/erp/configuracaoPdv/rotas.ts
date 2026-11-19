import { Router } from 'express';
import { z } from 'zod';
import { exigirAdministrador } from '../../../core/auth/middleware.js';
import { requisicaoInvalida } from '../../../core/erros.js';
import { noTenant, validar, zUuid } from '../../../core/http.js';
import type { Trx } from '../../../db/contexto.js';

/**
 * /api/configuracao-pdv — configurações da frente de caixa da empresa logada.
 * Todos leem (o PDV aplica ao abrir); só o administrador altera. Vendedor e cliente padrão voltam com o nome,
 * para o PDV mostrar sem outra consulta; usuário inativo ou cliente excluído não vale como padrão.
 */
export const configuracaoPdvRotas = Router();

const zConfiguracao = z.object({
  permitirAlterarValor: z.boolean().default(false),
  /** Venda com total acima de exigirCpfAcima só finaliza com o CPF/CNPJ do cliente */
  exigirCpf: z.boolean().default(false),
  exigirCpfAcima: z.coerce.number().min(0).max(99_999_999).default(500).transform((v) => Math.round(v * 100) / 100),
  vendedorPadraoId: zUuid.nullable().default(null),
  /** Obrigatório: venda de balcão sai para ele (pré-cadastrado: CONSUMIDOR NÃO INFORMADO) */
  clientePadraoId: zUuid,
});

async function ler(trx: Trx) {
  const c = await trx.selectFrom('configuracaoPdv').select(['permitirAlterarValor', 'exigirCpf', 'exigirCpfAcima', 'vendedorPadraoId', 'clientePadraoId']).executeTakeFirst();
  const vendedor = c?.vendedorPadraoId
    ? await trx.selectFrom('usuarios').select(['id', 'nome']).where('id', '=', c.vendedorPadraoId).where('ativo', '=', true).executeTakeFirst()
    : undefined;
  const cliente = c?.clientePadraoId
    ? await trx.selectFrom('pessoas').select(['id', 'nome', 'documento']).where('id', '=', c.clientePadraoId).executeTakeFirst()
    : undefined;
  return {
    permitirAlterarValor: c?.permitirAlterarValor ?? false,
    exigirCpf: c?.exigirCpf ?? false,
    exigirCpfAcima: c ? Number(c.exigirCpfAcima) : 500,
    vendedorPadrao: vendedor ?? null,
    clientePadrao: cliente ?? null,
  };
}

configuracaoPdvRotas.get('/', async (req, res) => {
  res.json(await noTenant(req, ler));
});

configuracaoPdvRotas.put('/', exigirAdministrador, async (req, res) => {
  const d = validar(zConfiguracao, req.body);
  res.json(
    await noTenant(req, async (trx) => {
      if (d.vendedorPadraoId) {
        const u = await trx.selectFrom('usuarios').select('id').where('id', '=', d.vendedorPadraoId).where('ativo', '=', true).executeTakeFirst();
        if (!u) throw requisicaoInvalida('Vendedor não encontrado', { vendedorPadraoId: 'Selecione um usuário ativo' });
      }
      const p = await trx.selectFrom('pessoas').select('id').where('id', '=', d.clientePadraoId).executeTakeFirst();
      if (!p) throw requisicaoInvalida('Cliente não encontrado', { clientePadraoId: 'Selecione um cliente cadastrado' });
      await trx
        .insertInto('configuracaoPdv')
        .values(d)
        .onConflict((oc) => oc.column('tenantId').doUpdateSet(d))
        .execute();
      return ler(trx);
    }),
  );
});
