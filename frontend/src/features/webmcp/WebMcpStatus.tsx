import { Link } from 'react-router-dom';
import { Bot } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { useWebMcp } from './context';

/** Header badge showing whether business tools are exposed to an in-browser AI agent. */
export function WebMcpStatus({ className }: { className?: string }) {
  const { supported, registered, error, syncing } = useWebMcp();

  const label = !supported
    ? 'WebMCP off'
    : error
      ? 'WebMCP error'
      : syncing
        ? 'WebMCP…'
        : `WebMCP · ${registered.length} tools`;
  const hint = !supported
    ? 'Not supported in this browser. Browser AI agents cannot use your business tools here.'
    : error
      ? `Could not register tools: ${error}`
      : `${registered.length} business tools are available to your browser's AI agent, acting as you. Writes still need confirmation via commit_operation.`;

  return (
    <Tooltip>
      <TooltipTrigger render={<Link to="/assistant-tools" aria-label={`${label}. ${hint}`} />}>
        <Badge
          variant={supported && !error ? 'secondary' : 'outline'}
          className={cn('cursor-pointer gap-1', error && 'text-destructive', className)}
        >
          <Bot
            className={cn(
              supported && !error && registered.length
                ? 'text-emerald-600 dark:text-emerald-400'
                : 'opacity-60',
            )}
          />
          <span className="hidden sm:inline">{label}</span>
        </Badge>
      </TooltipTrigger>
      <TooltipContent side="bottom">{hint}</TooltipContent>
    </Tooltip>
  );
}

export default WebMcpStatus;
