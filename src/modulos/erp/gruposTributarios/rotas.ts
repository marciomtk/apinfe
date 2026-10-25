import { Router } from 'express';
import { noTenant, validar, zUuid } from '../../../core/http.js';
import { excluirGrupo, listarGrupos, salvarGrupo, usaCsosn, zGrupo } from './servico.js';

/** /api/grupos-tributarios — grupos tributários da empresa (a tributação que os produtos usam) */
export const gruposTributariosRotas = Router();

// GET → { usaCsosn, grupos }: usaCsosn diz qual campo de ICMS o regime da empresa exige (CSOSN ou CST)
gruposTributariosRotas.get('/', async (req, res) => {
  res.json(await noTenant(req, async (trx) => ({ usaCsosn: await usaCsosn(trx), grupos: await listarGrupos(trx) })));
});

gruposTributariosRotas.post('/', async (req, res) => {
  const d = validar(zGrupo, req.body);
  res.status(201).json(await noTenant(req, (trx) => salvarGrupo(trx, null, d)));
});

gruposTributariosRotas.put('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const d = validar(zGrupo, req.body);
  res.json(await noTenant(req, (trx) => salvarGrupo(trx, id, d)));
});

gruposTributariosRotas.delete('/:id', async (req, res) => {
  const id = validar(zUuid, req.params.id);
  await noTenant(req, (trx) => excluirGrupo(trx, id));
  res.sendStatus(204);
});
