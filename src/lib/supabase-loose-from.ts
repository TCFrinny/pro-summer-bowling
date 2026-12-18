/**
 * Untyped access to tables that are not in the generated database types.
 *
 * `client.from` reads `this.rest` internally, so it must never be pulled off
 * the client as a bare function (`const from = sb.from`): calling that throws
 * "Cannot read properties of undefined (reading 'rest')". This helper keeps
 * the client as the receiver.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type LooseFrom = (table: string) => any;

export function looseFrom(client: { from: unknown }): LooseFrom {
  return (table) => (client.from as LooseFrom).call(client, table);
}
