import { createHash, randomBytes } from 'node:crypto';
import { Router, type Request } from 'express';
import { sql } from 'kysely';
import { z } from 'zod';
import { exigirAdministrador } from '../../../core/auth/middleware.js';
import { conflito, ErroApi, naoEncontrado } from '../../../core/erros.js';
import { noTenant, validar, zObrigatorio, zTexto, zUuid } from '../../../core/http.js';
import type { Trx } from '../../../db/contexto.js';

/**
 * /api/pdvs-instalados — PDVs da frente de caixa instalada (aplicativo Electron).
 *
 * O PDV online (navegador) usa a série única da configuração de NFC-e, para qualquer caixa. Cada PDV instalado
 * tem a sua série: na instalação, o aplicativo (com um administrador logado) escolhe um PDV livre e a máquina
 * fica vinculada a ele (POST /:id/vincular devolve o token do terminal, uma vez só). O terminal numera as NFC-e
 * da série e informa o último número (POST /terminal/numeracao, que só cresce); ao abrir, confere o vínculo
 * (POST /terminal/conferir). As rotas /terminal pedem o usuário logado e o token no cabeçalho X-Pdv-Token.
 *
 * Todos leem; só o administrador cadastra, altera, exclui, vincula e desvincula. Série e último número só mudam
 * enquanto o PDV nunca foi instalado; só se exclui PDV que nunca foi instalado (o resto se inativa).
 */
export const pdvsInstaladosRotas = Router();

/** NFC-e (modelo 65): 1 a 889; 890–999 são reservadas pela SEFAZ */
const zSerie = z.coerce.number({ error: 'Informe a série' }).int('Só números').min(1, 'Série de 1 a 889').max(889, 'Série de 1 a 889');
const zUltimoNumero = z.coerce.number({ error: 'Informe o número' }).int('Só números').min(0, 'Não pode ser negativo').max(999_999_999, 'Até 999.999.999');

const zPdv = z.object({
  nome: zObrigatorio(60),
  serie: zSerie,
  ultimoNumero: zUltimoNumero.default(0),
  ativo: z.boolean().default(true),
});

const zVincular = z.object({
  /** Identificação estável da máquina, gerada pelo aplicativo */
  maquinaId: zObrigatorio(200),
  maquinaNome: zTexto(120),
  maquinaSistema: zTexto(120),
  appVersao: zTexto(40),
});

const COLUNAS = [
  'id',
  'codigo',
  'nome',
  'serie',
  'ultimoNumero',
  'ativo',
  'tokenHash',
  'maquinaId',
  'maquinaNome',
  'maquinaSistema',
  'appVersao',
  'vinculadoEm',
  'ultimoContatoEm',
  'primeiraInstalacaoEm',
] as const;

type Linha = {
  id: string;
  codigo: string;
  nome: string;
  serie: number;
  ultimoNumero: string;
  ativo: boolean;
  tokenHash: string | null;
  maquinaId: string | null;
  maquinaNome: string | null;
  maquinaSistema: string | null;
  appVersao: string | null;
  vinculadoEm: Date | null;
  ultimoContatoEm: Date | null;
  primeiraInstalacaoEm: Date | null;
};

/** O token (nem o hash) e o id da máquina nunca saem da API */
const paraPdv = (l: Linha) => ({
  id: l.id,
  codigo: Number(l.codigo),
  nome: l.nome,
  serie: l.serie,
  ultimoNumero: Number(l.ultimoNumero),
  proximoNumero: Number(l.ultimoNumero) + 1,
  ativo: l.ativo,
  /** Já foi instalado alguma vez: série e número passam a ser do terminal */
  instalado: !!l.primeiraInstalacaoEm,
  vinculado: !!l.tokenHash,
  maquina: l.tokenHash ? { nome: l.maquinaNome ?? '', sistema: l.maquinaSistema ?? '', appVersao: l.appVersao ?? '' } : null,
  vinculadoEm: l.vinculadoEm,
  ultimoContatoEm: l.ultimoContatoEm,
});

const hashToken = (token: string) => createHash('sha256').update(token, 'utf8').digest('hex');

async function obter(trx: Trx, id: string, travar = false) {
  const l = await trx
    .selectFrom('pdvsInstalados')
    .select(COLUNAS)
    .where('id', '=', id)
    .$if(travar, (q) => q.forUpdate())
    .executeTakeFirst();
  if (!l) throw naoEncontrado('PDV não encontrado');
  return l;
}

/** Série do PDV online: a da configuração de NFC-e (sem configuração, a 1, que é a que a configuração sugere) */
async function serieOnline(trx: Trx) {
  const c = await trx.selectFrom('configuracaoNotas').select('nfce').executeTakeFirst();
  return Number((c?.nfce as { serie?: string } | null)?.serie || 1);
}

/** A série não pode ser a do PDV online nem a de outro PDV instalado */
async function conferirSerie(trx: Trx, serie: number, id: string | null) {
  if (serie === (await serieOnline(trx)))
    throw conflito(`A série ${serie} é a do PDV online (Configurar notas fiscais → NFC-e). Escolha outra série para este PDV.`, { serie: 'Série do PDV online' });
  const outro = await trx
    .selectFrom('pdvsInstalados')
    .select('nome')
    .where('serie', '=', serie)
    .$if(!!id, (q) => q.where('id', '<>', id!))
    .executeTakeFirst();
  if (outro) throw conflito(`A série ${serie} já é do PDV "${outro.nome}"`, { serie: `Série do PDV "${outro.nome}"` });
}

async function conferirNome(trx: Trx, nome: string, id: string | null) {
  const outro = await trx
    .selectFrom('pdvsInstalados')
    .select('id')
    .where((eb) => eb(eb.fn('lower', ['nome']), '=', nome.toLowerCase()))
    .$if(!!id, (q) => q.where('id', '<>', id!))
    .executeTakeFirst();
  if (outro) throw conflito(`Já existe um PDV com o nome "${nome}"`, { nome: 'Nome já usado em outro PDV' });
}

/* ---------- Terminal (aplicativo instalado) ---------- */

/** PDV da máquina pelo token do cabeçalho X-Pdv-Token (no tenant do usuário logado) */
async function pdvDoTerminal(req: Request, trx: Trx) {
  const token = req.header('x-pdv-token')?.trim();
  const l = token
    ? await trx.selectFrom('pdvsInstalados').select(COLUNAS).where('tokenHash', '=', hashToken(token)).forUpdate().executeTakeFirst()
    : undefined;
  if (!l)
    throw new ErroApi(
      403,
      'Esta máquina não está vinculada a um PDV desta empresa (ou foi desvinculada no site). Vincule de novo em "Escolher PDV".',
      'terminal_desvinculado',
    );
  return l;
}

// POST /api/pdvs-instalados/terminal/conferir — o aplicativo confere o vínculo ao abrir (e registra o contato)
pdvsInstaladosRotas.post('/terminal/conferir', async (req, res) => {
  const { appVersao } = validar(z.object({ appVersao: zTexto(40) }), req.body ?? {});
  res.json(
    await noTenant(req, async (trx) => {
      const l = await pdvDoTerminal(req, trx);
      const atualizado = await trx
        .updateTable('pdvsInstalados')
        .set({ ultimoContatoEm: sql<Date>`now()`, ...(appVersao ? { appVersao } : {}) })
        .where('id', '=', l.id)
        .returning(COLUNAS)
        .executeTakeFirstOrThrow();
      return paraPdv(atualizado);
    }),
  );
});

// POST /api/pdvs-instalados/terminal/numeracao — último número usado pelo terminal (só cresce)
pdvsInstaladosRotas.post('/terminal/numeracao', async (req, res) => {
  const { ultimoNumero } = validar(z.object({ ultimoNumero: zUltimoNumero }), req.body);
  res.json(
    await noTenant(req, async (trx) => {
      const l = await pdvDoTerminal(req, trx);
      const atualizado = await trx
        .updateTable('pdvsInstalados')
        .set({ ultimoNumero: sql<string>`greatest(ultimo_numero, ${ultimoNumero})`, ultimoContatoEm: sql<Date>`now()` })
        .where('id', '=', l.id)
        .returning(COLUNAS)
        .executeTakeFirstOrThrow();
      return paraPdv(atualizado);
    }),
  );
});

/* ---------- Cadastro (site) ---------- */

pdvsInstaladosRotas.get('/', async (req, res) => {
  res.json(
    await noTenant(req, async (trx) => {
      const linhas = await trx.selectFrom('pdvsInstalados').select(COLUNAS).orderBy('codigo').execute();
      return { serieOnline: await serieOnline(trx), pdvs: linhas.map(paraPdv) };
    }),
  );
});

pdvsInstaladosRotas.post('/', exigirAdministrador, async (req, res) => {
  const d = validar(zPdv, req.body);
  res.status(201).json(
    await noTenant(req, async (trx) => {
      await conferirNome(trx, d.nome, null);
      await conferirSerie(trx, d.serie, null);
      return paraPdv(await trx.insertInto('pdvsInstalados').values(d).returning(COLUNAS).executeTakeFirstOrThrow());
    }),
  );
});

pdvsInstaladosRotas.put('/:id', exigirAdministrador, async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const d = validar(zPdv, req.body);
  res.json(
    await noTenant(req, async (trx) => {
      const l = await obter(trx, id, true);
      await conferirNome(trx, d.nome, id);
      if (l.primeiraInstalacaoEm) {
        // Depois de instalado, a numeração é do terminal
        if (d.serie !== l.serie) throw conflito('A série não muda depois que o PDV foi instalado', { serie: 'PDV já instalado' });
        if (d.ultimoNumero !== Number(l.ultimoNumero)) throw conflito('O último número não muda depois que o PDV foi instalado: quem numera é o terminal', { ultimoNumero: 'PDV já instalado' });
      } else if (d.serie !== l.serie) await conferirSerie(trx, d.serie, id);
      const valores = l.primeiraInstalacaoEm ? { nome: d.nome, ativo: d.ativo } : d;
      return paraPdv(await trx.updateTable('pdvsInstalados').set(valores).where('id', '=', id).returning(COLUNAS).executeTakeFirstOrThrow());
    }),
  );
});

pdvsInstaladosRotas.delete('/:id', exigirAdministrador, async (req, res) => {
  const id = validar(zUuid, req.params.id);
  await noTenant(req, async (trx) => {
    const l = await obter(trx, id, true);
    if (l.primeiraInstalacaoEm) throw conflito('Este PDV já foi instalado e tem numeração de NFC-e: não pode ser excluído. Para deixar de usar, inative.');
    await trx.deleteFrom('pdvsInstalados').where('id', '=', id).execute();
  });
  res.status(204).end();
});

// POST /api/pdvs-instalados/:id/vincular — instalação: a máquina passa a ser este PDV (devolve o token uma vez só)
pdvsInstaladosRotas.post('/:id/vincular', exigirAdministrador, async (req, res) => {
  const id = validar(zUuid, req.params.id);
  const m = validar(zVincular, req.body);
  res.json(
    await noTenant(req, async (trx) => {
      const l = await obter(trx, id, true);
      if (!l.ativo) throw conflito(`O PDV "${l.nome}" está inativo: ative no site antes de instalar`);
      // Reinstalar na mesma máquina vale (troca o token); em outra, só depois de desvincular no site
      if (l.tokenHash && l.maquinaId !== m.maquinaId)
        throw conflito(`O PDV "${l.nome}" já está instalado em outra máquina${l.maquinaNome ? ` (${l.maquinaNome})` : ''}. Desvincule no site para instalar nesta.`);
      const outro = await trx.selectFrom('pdvsInstalados').select('nome').where('maquinaId', '=', m.maquinaId).where('id', '<>', id).executeTakeFirst();
      if (outro) throw conflito(`Esta máquina já está vinculada ao PDV "${outro.nome}". Desvincule no site antes de escolher outro PDV.`);
      const token = `pdv_${randomBytes(32).toString('base64url')}`;
      const atualizado = await trx
        .updateTable('pdvsInstalados')
        .set({
          tokenHash: hashToken(token),
          maquinaId: m.maquinaId,
          maquinaNome: m.maquinaNome || null,
          maquinaSistema: m.maquinaSistema || null,
          appVersao: m.appVersao || null,
          vinculadoEm: sql<Date>`now()`,
          vinculadoPor: req.usuario!.id,
          ultimoContatoEm: sql<Date>`now()`,
          primeiraInstalacaoEm: sql<Date>`coalesce(primeira_instalacao_em, now())`,
        })
        .where('id', '=', id)
        .returning(COLUNAS)
        .executeTakeFirstOrThrow();
      return { token, pdv: paraPdv(atualizado) };
    }),
  );
});

// POST /api/pdvs-instalados/:id/desvincular — a máquina deixa de emitir por este PDV (o token deixa de valer)
pdvsInstaladosRotas.post('/:id/desvincular', exigirAdministrador, async (req, res) => {
  const id = validar(zUuid, req.params.id);
  res.json(
    await noTenant(req, async (trx) => {
      const l = await obter(trx, id, true);
      if (!l.tokenHash) throw conflito(`O PDV "${l.nome}" não está vinculado a nenhuma máquina`);
      const atualizado = await trx
        .updateTable('pdvsInstalados')
        .set({ tokenHash: null, maquinaId: null, maquinaNome: null, maquinaSistema: null, appVersao: null, vinculadoEm: null, vinculadoPor: null })
        .where('id', '=', id)
        .returning(COLUNAS)
        .executeTakeFirstOrThrow();
      return paraPdv(atualizado);
    }),
  );
});
