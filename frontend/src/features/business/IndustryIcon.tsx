import {
  Briefcase,
  Dumbbell,
  GraduationCap,
  Handshake,
  Scissors,
  Stethoscope,
  Wrench,
  type LucideIcon,
  type LucideProps,
} from 'lucide-react';

/** Icons named by shared/industries.ts templates (explicit map keeps the bundle small). */
const ICONS: Record<string, LucideIcon> = {
  Briefcase,
  Dumbbell,
  GraduationCap,
  Handshake,
  Scissors,
  Stethoscope,
  Wrench,
};

export function IndustryIcon({ name, ...props }: { name: string } & LucideProps) {
  const Icon = ICONS[name] ?? Briefcase;
  return <Icon aria-hidden="true" {...props} />;
}
