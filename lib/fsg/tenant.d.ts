export const MAIN_TENANT: string;
export function assertTenant(tenant: string): string;
export function assertId(id: string, label?: string): string;
export function objectKey(...parts: string[]): string;
