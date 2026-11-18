import { Router } from 'express';
import { z } from 'zod';
import type { Trx } from '../../../db/contexto.js';
import { requisicaoInvalida } from '../../../core/erros.js';
import { noTenant, validar } from '../../../core/http.js';

/*
 * /api/favoritos — favoritos do usuário logado: menus do menu lateral (chave = rota) e relatórios (chave = nome).
 * Cada usuário vê só os seus. Lista pequena (limite por tipo), então vem inteira, na ordem em que foram adicionados.
 */
export const favoritosRotas = Router();

const LIMITE_POR_TIPO = 200;
const zTipo = z.enum(['menu', 'relatorio']);
const zFavorito = z.object({
  tipo: zTipo,
  chave: z.string().trim().min(1).max(300),
  rotulo: z.string().trim().max(200).default(''),
});

const listar = (trx: Trx, usuarioId: string) =>
  trx.selectFrom('favoritosUsuario').select(['tipo', 'chave', 'rotulo']).where('usuarioId', '=', usuarioId).orderBy('criadoEm').orderBy('codigo').execute();

async function incluir(trx: Trx, usuarioId: string, f: z.infer<typeof zFavorito>) {
  const ja = await trx.selectFrom('favoritosUsuario').select('id').where('usuarioId', '=', usuarioId).where('tipo', '=', f.tipo).where('chave', '=', f.chave).executeTakeFirst();
  if (ja) return false;
  const { n } = await trx
    .selectFrom('favoritosUsuario')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('usuarioId', '=', usuarioId)
    .where('tipo', '=', f.tipo)
    .executeTakeFirstOrThrow();
  if (Number(n) >= LIMITE_POR_TIPO) throw requisicaoInvalida(`Limite de ${LIMITE_POR_TIPO} favoritos atingido`);
  await trx.insertInto('favoritosUsuario').values({ usuarioId, ...f }).execute();
  return true;
}

favoritosRotas.get('/', async (req, res) => {
  res.json(await noTenant(req, (trx) => listar(trx, req.usuario!.id)));
});

favoritosRotas.post('/', async (req, res) => {
  const f = validar(zFavorito, req.body);
  res.status(201).json(
    await noTenant(req, async (trx) => {
      await incluir(trx, req.usuario!.id, f);
      return listar(trx, req.usuario!.id);
    }),
  );
});

favoritosRotas.delete('/', async (req, res) => {
  const { tipo, chave } = validar(z.object({ tipo: zTipo, chave: z.string().trim().min(1).max(300) }), req.body);
  res.json(
    await noTenant(req, async (trx) => {
      await trx.deleteFrom('favoritosUsuario').where('usuarioId', '=', req.usuario!.id).where('tipo', '=', tipo).where('chave', '=', chave).execute();
      return listar(trx, req.usuario!.id);
    }),
  );
});

/** Importação única dos favoritos que estavam no navegador (mantém a ordem; ignora os que já existem) */
favoritosRotas.post('/importar', async (req, res) => {
  const { favoritos } = validar(z.object({ favoritos: z.array(zFavorito).max(LIMITE_POR_TIPO) }), req.body);
  res.json(
    await noTenant(req, async (trx) => {
      let importados = 0;
      for (const f of favoritos) if (await incluir(trx, req.usuario!.id, f)) importados++;
      return { importados, favoritos: await listar(trx, req.usuario!.id) };
    }),
  );
});
