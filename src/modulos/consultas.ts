import { Router } from 'express';
import { limitarTentativas } from '../core/auth/middleware.js';
import { consultarCnpj } from '../core/cnpja.js';

/**
 * /consultas/cnpj/:cnpj — dados públicos de uma empresa na Receita (via CNPJá), para preencher cadastros.
 * Montado no ERP e na plataforma (já autenticados); limitado por usuário para não esgotar a cota.
 */
export const consultasRotas = Router();

consultasRotas.get(
  '/cnpj/:cnpj',
  limitarTentativas(20, 60_000, (req) => `cnpj:${req.usuario?.id ?? req.ip}`),
  async (req, res) => {
    res.json(await consultarCnpj(String(req.params.cnpj)));
  },
);
