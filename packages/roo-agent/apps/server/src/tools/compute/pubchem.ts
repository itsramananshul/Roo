/**
 * Compound lookup through PubChem's free PUG REST API (no key). Names,
 * CIDs, formulas and SMILES resolve to CIDs; properties come back as one
 * table. Only the query itself is sent.
 */

import { fetchJson, LookupError } from './net'

const PUG = 'https://pubchem.ncbi.nlm.nih.gov/rest/pug'
const PROPERTIES = [
  'Title',
  'IUPACName',
  'MolecularFormula',
  'MolecularWeight',
  'ExactMass',
  'SMILES',
  'ConnectivitySMILES',
  'InChIKey',
  'XLogP',
  'TPSA',
  'Charge',
  'HBondDonorCount',
  'HBondAcceptorCount',
]
const MAX_RESULTS = 5

export type PubChemNamespace = 'name' | 'cid' | 'formula' | 'smiles'

export interface PubChemCompound {
  CID: number
  Title?: string
  IUPACName?: string
  MolecularFormula?: string
  MolecularWeight?: string
  ExactMass?: string
  SMILES?: string
  ConnectivitySMILES?: string
  InChIKey?: string
  XLogP?: number
  TPSA?: number
  Charge?: number
  HBondDonorCount?: number
  HBondAcceptorCount?: number
}

/** Guesses the namespace when the agent did not give one. */
export function guessNamespace(query: string): PubChemNamespace {
  const q = query.trim()
  if (/^\d+$/.test(q)) return 'cid'
  if (
    /^([A-Z][a-z]?\d*)+$/.test(q) &&
    /\d/.test(q) &&
    !/^[A-Z][a-z]+$/.test(q)
  ) {
    return 'formula'
  }
  if (/[=#@\\/[\]()]/.test(q) && !/\s/.test(q)) return 'smiles'
  return 'name'
}

export function pubchemUrl(namespace: PubChemNamespace, query: string): string {
  const props = PROPERTIES.join(',')
  if (namespace === 'formula') {
    return `${PUG}/compound/fastformula/${encodeURIComponent(query.trim())}/property/${props}/JSON?MaxRecords=${MAX_RESULTS}`
  }
  if (namespace === 'smiles') {
    // SMILES may contain "/" and "#", so it goes in the query string.
    return `${PUG}/compound/smiles/property/${props}/JSON?smiles=${encodeURIComponent(query.trim())}`
  }
  return `${PUG}/compound/${namespace}/${encodeURIComponent(query.trim())}/property/${props}/JSON`
}

export async function lookupCompound(
  query: string,
  namespace: PubChemNamespace = guessNamespace(query),
  signal?: AbortSignal,
): Promise<PubChemCompound[]> {
  try {
    const data = await fetchJson<{
      PropertyTable?: { Properties?: PubChemCompound[] }
    }>(pubchemUrl(namespace, query), { signal })
    return (data.PropertyTable?.Properties ?? []).slice(0, MAX_RESULTS)
  } catch (error) {
    if (
      error instanceof LookupError &&
      (error.status === 404 || error.status === 400)
    ) {
      return []
    }
    throw error
  }
}

export function formatCompounds(
  query: string,
  namespace: PubChemNamespace,
  compounds: PubChemCompound[],
): string {
  if (compounds.length === 0) {
    return `PubChem has no compound for ${namespace} "${query}".`
  }
  const blocks = compounds.map((c) => {
    const lines = [
      `${c.Title ?? 'Compound'} (PubChem CID ${c.CID}): https://pubchem.ncbi.nlm.nih.gov/compound/${c.CID}`,
      c.IUPACName && `  IUPAC name: ${c.IUPACName}`,
      c.MolecularFormula && `  Formula: ${c.MolecularFormula}`,
      c.MolecularWeight && `  Molecular weight: ${c.MolecularWeight} g/mol`,
      c.ExactMass && `  Exact (monoisotopic) mass: ${c.ExactMass}`,
      c.SMILES && `  SMILES: ${c.SMILES}`,
      c.ConnectivitySMILES &&
        c.ConnectivitySMILES !== c.SMILES &&
        `  Connectivity SMILES: ${c.ConnectivitySMILES}`,
      c.InChIKey && `  InChIKey: ${c.InChIKey}`,
      c.XLogP !== undefined && `  XLogP: ${c.XLogP}`,
      c.TPSA !== undefined && `  TPSA: ${c.TPSA} Å²`,
      c.Charge !== undefined && c.Charge !== 0 && `  Charge: ${c.Charge}`,
      c.HBondDonorCount !== undefined &&
        `  H-bond donors/acceptors: ${c.HBondDonorCount}/${c.HBondAcceptorCount ?? '?'}`,
    ]
    return lines.filter(Boolean).join('\n')
  })
  const more =
    namespace === 'formula' && compounds.length === MAX_RESULTS
      ? `\n(First ${MAX_RESULTS} isomers with this formula; search by name for a specific one.)`
      : ''
  return `${blocks.join('\n\n')}${more}\nSource: PubChem PUG REST.`
}
