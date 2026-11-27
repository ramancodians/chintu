import '@/lib/chintu-core';
import { useQuery } from '@tanstack/react-query';
import { getHealth } from '@chintu/core';

export function useHealth() {
  return useQuery({ queryKey: ['health'], queryFn: getHealth, retry: false });
}
