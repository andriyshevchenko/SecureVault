import { SecretCategory } from '@/lib/types'
import { CATEGORIES } from '@/lib/categories'
import { Button } from '@/components/ui/button'
import { Folders } from '@phosphor-icons/react'
import { cn } from '@/lib/utils'

interface CategoryFilterProps {
  selected: SecretCategory | 'all'
  onSelect: (category: SecretCategory | 'all') => void
  /** Categories that have at least one secret; only these get a button. Omit to show all. */
  available?: ReadonlySet<string>
}

export function CategoryFilter({ selected, onSelect, available }: CategoryFilterProps) {
  // With many types, show only the ones in use (and the selected one) to keep the bar short.
  const categories: { value: SecretCategory | 'all'; label: string }[] = [
    { value: 'all', label: 'All' },
    ...CATEGORIES.filter((c) => !available || available.has(c.value) || c.value === selected),
  ]
  return (
    <div className="flex items-center gap-2 flex-wrap">
      <Folders className="text-muted-foreground hidden md:block" weight="duotone" />
      {categories.map((category) => (
        <Button
          key={category.value}
          variant="outline"
          size="sm"
          onClick={() => onSelect(category.value)}
          className={cn(
            'transition-all',
            selected === category.value
              ? 'bg-accent text-accent-foreground border-accent hover:bg-accent/90'
              : 'hover:bg-accent/10 hover:border-accent/30'
          )}
        >
          {category.label}
        </Button>
      ))}
    </div>
  )
}
