'use strict'

// A deterministic provider for the quickstart. Runs entirely in the CLI process.
module.exports = async ({ phase, signal }) => {
  signal.throwIfAborted()
  return { summary: `Phase ${phase.phaseId} terminée par le fournisseur de démonstration.` }
}
