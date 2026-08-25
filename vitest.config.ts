import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // Os testes ponta a ponta sobem servidores HTTP locais e esperam entregas
    // em segundo plano; o padrão de 5s é apertado demais em máquina carregada.
    testTimeout: 20_000,
    hookTimeout: 20_000,
  },
});
