/**
 * Compound lookup through PubChem's free PUG REST API (no key). Names,
 * CIDs, formulas and SMILES resolve to CIDs; properties come back as one
 * table. Only the query itself is sent.
 */

import { parseFormula } from './chemistry'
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

function looksLikeFormula(query: string): boolean {
  if (!/\d/.test(query) && !/[+-]|\^|\{/.test(query)) return false
  // Ring-closure labels in SMILES (C1CCCCC1) look like atom counts.
  if (/[A-Z][a-z]?1(?!\d)/.test(query)) return false
  if (!/[()[\]{}·•*.]/.test(query)) {
    const elements = query.match(/[A-Z][a-z]?/g) ?? []
    if (new Set(elements).size !== elements.length) return false
  }
  try {
    return parseFormula(query).counts.size > 0
  } catch {
    return false
  }
}

function looksLikeSmiles(query: string): boolean {
  if (!query || /\s/.test(query)) return false
  if (/^[A-Z][a-z]?$/.test(query)) return false
  if (/[=#@\\/[\]]/.test(query)) return true
  if (!/^[A-Za-z0-9()+\-.]+$/.test(query)) return false
  if (!/^(?:Cl|Br|[BCNOPSFIcnops]|\d|[()]|[+\-.])+$/.test(query)) return false
  // Plain names in lower case are names, not aromatic SMILES.
  return /[BCNOPSFI]/.test(query) || /\d/.test(query)
}

/** Guesses the namespace when the agent did not give one. */
export function guessNamespace(query: string): PubChemNamespace {
  const q = query.trim()
  if (/^\d+$/.test(q)) return 'cid'
  if (!/\s/.test(q) && looksLikeFormula(q)) return 'formula'
  if (looksLikeSmiles(q)) return 'smiles'
  return 'name'
}

/** Hill-order formula for PubChem's formula endpoint: Ca(OH)2 → CaH2O2. */
function formulaQuery(query: string): string {
  try {
    const { counts, charge } = parseFormula(query)
    const elements = [...counts.keys()]
    const ordered = counts.has('C')
      ? [
          'C',
          ...(counts.has('H') ? ['H'] : []),
          ...elements.filter((e) => e !== 'C' && e !== 'H').sort(),
        ]
      : [...elements].sort()
    const formula = ordered
      .map(
        (element) =>
          `${element}${counts.get(element) === 1 ? '' : counts.get(element)}`,
      )
      .join('')
    if (!charge) return formula
    const magnitude = Math.abs(charge)
    return `${formula}${charge > 0 ? '+' : '-'}${magnitude === 1 ? '' : magnitude}`
  } catch {
    return query
  }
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

export interface CompoundLookup {
  namespace: PubChemNamespace
  compounds: PubChemCompound[]
}

async function lookupKind(
  query: string,
  namespace: PubChemNamespace,
  signal?: AbortSignal,
): Promise<PubChemCompound[]> {
  const target = namespace === 'formula' ? formulaQuery(query) : query
  try {
    const data = await fetchJson<{
      PropertyTable?: { Properties?: PubChemCompound[] }
    }>(pubchemUrl(namespace, target), { signal })
    return (data.PropertyTable?.Properties ?? []).slice(0, MAX_RESULTS)
  } catch (error) {
    if (error instanceof LookupError && error.status === 404) return []
    throw error
  }
}

export async function lookupCompound(
  query: string,
  namespace?: PubChemNamespace,
  signal?: AbortSignal,
): Promise<CompoundLookup> {
  const first = namespace ?? guessNamespace(query)
  if (namespace) {
    return { namespace, compounds: await lookupKind(query, namespace, signal) }
  }
  const order: PubChemNamespace[] = [
    first,
    ...(['name', 'formula', 'smiles'] as const).filter(
      (kind) => kind !== first,
    ),
  ]
  for (const candidate of order) {
    try {
      const compounds = await lookupKind(query, candidate, signal)
      if (compounds.length > 0) return { namespace: candidate, compounds }
    } catch (error) {
      if (error instanceof LookupError && error.status === 400) continue
      throw error
    }
  }
  return { namespace: first, compounds: [] }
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
