import '@/lib/d10-core';
import { useQuery } from '@tanstack/react-query';
import { getHealth } from '@d10/core';

export function useHealth() {
  return useQuery({ queryKey: ['health'], queryFn: getHealth, retry: false });
}
