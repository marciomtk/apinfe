/*
 * @rinocode/fiscal — núcleo fiscal do Rinocode ERP.
 *
 * Monta, assina e transmite os documentos fiscais, sem banco e sem servidor: quem usa (a API, o PDV
 * instalado) cuida de gravar, numerar e mostrar. O que depende do ambiente (HTTP com mTLS, criptografia,
 * GZip) entra pela `Plataforma`; para Node, use `plataformaNode()` de `@rinocode/fiscal/node`.
 *
 * Hoje: NFS-e do padrão nacional (DPS, cancelamento, Sefin Nacional e DANFSe) e NFC-e (modelo 65: montagem, assinatura,
 * QR Code 2 e 3, contingência off-line, autorização síncrona, consulta, cancelamento e inutilização). A seguir: NF-e.
 */

export * from './erros.js';
export type * from './plataforma.js';
export { assinaturaXml, certificadoBase64, escaparXml } from './xml/xmldsig.js';
export { lerCertificadoA1, pemDoCertificadoA1, type InfoCertificado } from './certificado.js';

export * from './nfse/dps.js';
export * from './nfse/sefin.js';
export { gerarDanfse, type MunicipioDanfse, type OpcoesDanfse } from './nfse/danfse.js';

export * from './nfe/uf.js';
export * from './nfe/nfce.js';
export * from './nfe/sefaz.js';
export { gerarDanfeNfce, type OpcoesDanfeNfce } from './nfe/danfeNfce.js';
export { soDigitos as digitosNfe, texto as textoNfe } from './nfe/formato.js';
