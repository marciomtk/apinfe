import { Router } from 'express';
import { z } from 'zod';
import { naoEncontrado } from '../../../core/erros.js';
import { noTenant, validar, zUuid } from '../../../core/http.js';

/**
 * /api/pessoas/:pessoaId/veiculos — frota de veículos do cliente (oficinas, com "Habilitar frota").
 * Cada veículo guarda os valores dos campos personalizados da OS (chave = id do campo).
 */
export const veiculosRotas = Router({ mergeParams: true });

const zVeiculo = z.object({
  valores: z
    .record(z.string().max(40), z.string().max(120))
    .refine((v) => Object.keys(v).length <= 10, 'No máximo 10 campos')
    .refine((v) => Object.values(v).some((x) => x.trim()), 'Preencha ao menos um campo do veículo'),
});

const publico = (v: { id: string; codigo: string | number; pessoaId: string; valores: Record<string, string> }) => ({
  id: v.id,
  codigo: Number(v.codigo),
  pessoaId: v.pessoaId,
  valores: v.valores,
});

const pessoaDaUrl = (params: Record<string, string>) => validar(zUuid, params.pessoaId);

// GET /api/pessoas/:pessoaId/veiculos
veiculosRotas.get('/', async (req, res) => {
  const pessoaId = pessoaDaUrl(req.params);
  const lista = await noTenant(req, (trx) => trx.selectFrom('pessoaVeiculos').select(['id', 'codigo', 'pessoaId', 'valores']).where('pessoaId', '=', pessoaId).orderBy('codigo').execute());
  res.json(lista.map(publico));
});

// POST /api/pessoas/:pessoaId/veiculos
veiculosRotas.post('/', async (req, res) => {
  const pessoaId = pessoaDaUrl(req.params);
  const d = validar(zVeiculo, req.body);
  const v = await noTenant(req, async (trx) => {
    const pessoa = await trx.selectFrom('pessoas').select('id').where('id', '=', pessoaId).executeTakeFirst();
    if (!pessoa) throw naoEncontrado('Cliente não encontrado');
    return trx.insertInto('pessoaVeiculos').values({ pessoaId, valores: JSON.stringify(d.valores) }).returning(['id', 'codigo', 'pessoaId', 'valores']).executeTakeFirstOrThrow();
  });
  res.status(201).json(publico(v));
});

// PUT /api/pessoas/:pessoaId/veiculos/:id
veiculosRotas.put('/:id', async (req, res) => {
  const pessoaId = pessoaDaUrl(req.params);
  const id = validar(zUuid, req.params.id);
  const d = validar(zVeiculo, req.body);
  const v = await noTenant(req, (trx) =>
    trx
      .updateTable('pessoaVeiculos')
      .set({ valores: JSON.stringify(d.valores) })
      .where('id', '=', id)
      .where('pessoaId', '=', pessoaId)
      .returning(['id', 'codigo', 'pessoaId', 'valores'])
      .executeTakeFirst(),
  );
  if (!v) throw naoEncontrado('Veículo não encontrado');
  res.json(publico(v));
});

// DELETE /api/pessoas/:pessoaId/veiculos/:id
veiculosRotas.delete('/:id', async (req, res) => {
  const pessoaId = pessoaDaUrl(req.params);
  const id = validar(zUuid, req.params.id);
  const r = await noTenant(req, (trx) => trx.deleteFrom('pessoaVeiculos').where('id', '=', id).where('pessoaId', '=', pessoaId).executeTakeFirst());
  if (!Number(r.numDeletedRows)) throw naoEncontrado('Veículo não encontrado');
  res.sendStatus(204);
});
