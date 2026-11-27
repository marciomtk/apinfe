import { createHash, createSign } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import tls, { type SecureContextOptions } from 'node:tls';
import zlib from 'node:zlib';
import { FalhaComunicacao } from '../erros.js';
import type { Cripto, Plataforma, RequisicaoHttp, RespostaHttp, Transporte } from '../plataforma.js';
import { RAIZES_ICP_BRASIL } from './icpBrasil.js';

/*
 * Implementação da plataforma para Node: a API e o PDV instalado (Electron, processo principal).
 * mTLS com o A1 da empresa direto no https do Node; http:// só para os servidores simulados dos testes.
 * Autoridades aceitas no certificado do servidor: as do Node + as raízes da ICP-Brasil (SEFAZ/SVRS) + as de `ca`.
 */

export const criptoNode: Cripto = {
  sha1Base64: (texto) => createHash('sha1').update(texto, 'utf8').digest('base64'),
  sha1Hex: (texto) => createHash('sha1').update(texto, 'utf8').digest('hex'),
  assinarRsaSha1Base64: (texto, chavePem) => createSign('RSA-SHA1').update(texto, 'utf8').sign(chavePem, 'base64'),
  gzipBase64: (texto) => zlib.gzipSync(Buffer.from(texto, 'utf8')).toString('base64'),
  gunzipBase64: (b64) => zlib.gunzipSync(Buffer.from(b64, 'base64')).toString('utf8'),
};

export interface OpcoesTransporteNode {
  /** Autoridades extras além das do Node (ex.: a cadeia de um órgão que o Node não conhece) */
  ca?: SecureContextOptions['ca'];
}

export function transporteNode(opcoes: OpcoesTransporteNode = {}): Transporte {
  const ca = [...tls.rootCertificates, ...RAIZES_ICP_BRASIL, ...(opcoes.ca ? [opcoes.ca].flat() : [])] as SecureContextOptions['ca'];
  return (r: RequisicaoHttp) => {
    const alvo = new URL(r.url);
    const seguro = alvo.protocol === 'https:';
    const corpo = r.corpo === undefined ? undefined : Buffer.from(r.corpo, 'utf8');
    return new Promise<RespostaHttp>((resolve, reject) => {
      const falha = (e: Error) => reject(e instanceof FalhaComunicacao ? e : new FalhaComunicacao(e.message));
      const req = (seguro ? https : http).request(
        alvo,
        {
          method: r.metodo,
          ...(seguro && { key: r.certificado.key, cert: r.certificado.cert, ca }),
          timeout: r.tempoLimiteMs ?? 60_000,
          headers: { ...r.cabecalhos, ...(corpo && { 'Content-Length': corpo.length }) },
        },
        (res) => {
          const partes: Buffer[] = [];
          res.on('data', (p: Buffer) => partes.push(p));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, corpo: Buffer.concat(partes).toString('utf8'), tipo: String(res.headers['content-type'] ?? '') }));
          res.on('error', falha);
        },
      );
      req.on('timeout', () => req.destroy(new Error('tempo esgotado')));
      req.on('error', falha);
      req.end(corpo);
    });
  };
}

export function plataformaNode(opcoes: OpcoesTransporteNode = {}): Plataforma {
  return { transporte: transporteNode(opcoes), cripto: criptoNode };
}
