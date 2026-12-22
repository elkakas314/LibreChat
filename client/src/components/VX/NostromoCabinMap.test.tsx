import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { Provider } from 'jotai';
import NostromoCabinMap, { type CabinNodeId } from './NostromoCabinMap';

const statuses = {
  manojos: 'UNKNOWN',
  vx13: 'DECLARED',
  agent: 'NOT_SELECTED',
  conversation: 'NUEVA',
  tasks: 'DISPONIBLE',
  hub: 'BAJO DEMANDA',
};

function mount() {
  const onOpenNode = jest.fn();
  render(
    <Provider>
      <NostromoCabinMap
        conversationId={null}
        statuses={statuses}
        onOpenNode={onOpenNode}
        renderPanel={(node: CabinNodeId) => <p data-testid="node-panel">Panel {node}</p>}
      />
    </Provider>,
  );
  return { onOpenNode };
}

test('starts with a compact NOSTROMO diagram and expands only the requested branch', () => {
  const { onOpenNode } = mount();
  expect(screen.getByTestId('nostromo-cabin-map')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /NOSTROMO, CABINA/ })).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByRole('button', { name: /LibreChat, FLUJO ACTIVO/ })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /^MANOJOS VX, UNKNOWN$/ })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /^VX13, DECLARED$/ })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Tentáculo Hub/ })).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: /LibreChat, FLUJO ACTIVO/ }));
  expect(screen.getByRole('button', { name: /^Agente, NOT_SELECTED$/ })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /^Tentáculo Hub, BAJO DEMANDA$/ })).toHaveAttribute('aria-expanded', 'false');
  expect(screen.getByTestId('node-panel')).toHaveTextContent('Panel librechat');

  fireEvent.click(screen.getByRole('button', { name: /^Tentáculo Hub, BAJO DEMANDA$/ }));
  expect(screen.getByRole('button', { name: /^Avisos, TENTÁCULO HUD$/ })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /^Estado técnico, READBACK$/ })).toBeInTheDocument();
  expect(onOpenNode).toHaveBeenLastCalledWith('hub');
});

test('selecting a connection preserves it as a node context panel without performing an action', () => {
  const { onOpenNode } = mount();
  fireEvent.click(screen.getByRole('button', { name: /Seleccionar conexión NOSTROMO con LibreChat/ }));
  expect(screen.getByRole('dialog', { name: 'Conexión seleccionada' })).toHaveTextContent('NOSTROMO ↔ LibreChat');
  expect(screen.getByText(/Seleccionarla no concede permisos ni ejecuta cambios/)).toBeInTheDocument();
  expect(onOpenNode).not.toHaveBeenCalled();
});
