import { createHash, createSign } from 'node:crypto';

/*
 * Assinatura XMLDSig "enveloped" dos documentos fiscais (NF-e, NFS-e): RSA-SHA1, C14N 1.0, referência ao
 * elemento pelo atributo Id. O XML é montado aqui mesmo, já na forma canônica (sem tag vazia, atributos na
 * ordem, texto com & < > escapados), então a forma canônica do elemento assinado é o próprio texto com o
 * namespace herdado declarado antes dos atributos.
 */

/** Texto em XML (e na forma canônica, que escapa igual): & < > */
export const escaparXml = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** O certificado (PEM) em base64 puro, para o X509Certificate */
export const certificadoBase64 = (certPem: string) => certPem.match(/-----BEGIN CERTIFICATE-----([\s\S]*?)-----END CERTIFICATE-----/)?.[1].replace(/\s/g, '') ?? '';

const sha1 = (texto: string) => createHash('sha1').update(texto, 'utf8').digest('base64');

/**
 * <Signature> do elemento com o Id informado. `canonico` é o elemento assinado na forma canônica (com o
 * xmlns herdado do pai, ex.: `<infDPS xmlns="..." Id="...">…</infDPS>`).
 */
export function assinaturaXml(id: string, canonico: string, chavePem: string, certPem: string) {
  const ds = 'http://www.w3.org/2000/09/xmldsig#';
  const signedInfo =
    `<SignedInfo xmlns="${ds}">` +
    '<CanonicalizationMethod Algorithm="http://www.w3.org/TR/2001/REC-xml-c14n-20010315"></CanonicalizationMethod>' +
    '<SignatureMethod Algorithm="http://www.w3.org/2000/09/xmldsig#rsa-sha1"></SignatureMethod>' +
    `<Reference URI="#${id}"><Transforms>` +
    '<Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"></Transform>' +
    '<Transform Algorithm="http://www.w3.org/TR/2001/REC-xml-c14n-20010315"></Transform>' +
    '</Transforms><DigestMethod Algorithm="http://www.w3.org/2000/09/xmldsig#sha1"></DigestMethod>' +
    `<DigestValue>${sha1(canonico)}</DigestValue></Reference></SignedInfo>`;
  const valor = createSign('RSA-SHA1').update(signedInfo).sign(chavePem, 'base64');
  return `<Signature xmlns="${ds}">${signedInfo}<SignatureValue>${valor}</SignatureValue><KeyInfo><X509Data><X509Certificate>${certificadoBase64(certPem)}</X509Certificate></X509Data></KeyInfo></Signature>`;
}
