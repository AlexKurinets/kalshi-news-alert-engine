'use strict';
// The error workflow: any workflow that stops on an error lands here, gets logged,
// and sends one Pushover notice naming the workflow and the node.

const out = (json) => ({ json });

function describe(items) {
  const j = (items[0] && items[0].json) || {};
  const execution = j.execution || {};
  const error = execution.error || {};
  const workflow = (j.workflow && j.workflow.name) || 'unknown workflow';
  const node = execution.lastNodeExecuted || (error.node && error.node.name) || 'unknown node';
  const message = String(error.message || 'no message').slice(0, 500);
  return [out({
    workflow, node, message, execution_id: execution.id ? String(execution.id) : null,
    notice: { kind: 'error', title: `Workflow failed: ${workflow}`, message: `Stopped at "${node}": ${message}`, html: 0, priority: 0 },
  })];
}

module.exports = { describe };
