import { Router } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import { ErroApi } from '../../core/erros.js';
import { sugerirDescricaoProduto } from '../../core/ia.js';
import { comPlataforma } from '../../db/contexto.js';
import { noTenant, validar } from '../../core/http.js';
import { configIa } from '../plataforma/ia/servico.js';

/**
 * /api/agente-ia — Agente Rino-I.A (Gemini, com a chave configurada no /adm).
 * POST /descricao-produto { nome, categoria?, unidade?, ingredientes?, formatado } → { html }
 * Descrição para o card do e-commerce (sem repetir o nome); empresa "Gourmet" recebe o tom de cardápio.
 */
export const agenteIaRotas = Router();

const zDescricao = z.object({
  nome: z.string({ error: 'Informe o nome do produto' }).trim().min(2, 'Informe o nome do produto').max(150),
  categoria: z.string().trim().max(100).optional(),
  unidade: z.string().trim().max(60).optional(),
  /** Insumos da ficha técnica */
  ingredientes: z.array(z.string().trim().min(1).max(100)).max(40).optional(),
  /** Com formatação (parágrafo + lista) ou texto simples */
  formatado: z.boolean().default(true),
});

agenteIaRotas.post('/descricao-produto', async (req, res) => {
  const d = validar(zDescricao, req.body);
  const config = await comPlataforma(undefined, configIa);
  if (!config) throw new ErroApi(409, 'O Agente Rino-I.A não está configurado (chave de IA no /adm)', 'ia_nao_configurada');
  const empresa = await noTenant(req, (trx) => trx.selectFrom('tenants').select('vendeGourmet').where('id', '=', sql<string>`app_tenant_id()`).executeTakeFirst());
  res.json({ html: await sugerirDescricaoProduto(config, { ...d, gourmet: !!empresa?.vendeGourmet }) });
});
