// shadcn/ui (New York, Radix) adapted to the desktop theme. MIT.
import type { ComponentProps } from 'react'
import { Slot, Switch as Primitive, Tooltip as Hint } from 'radix-ui'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from './utils'

const button = cva(
  'hd-control inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-md border border-solid text-sm font-medium disabled:pointer-events-none disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-ring [&_svg]:size-4 [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        default: 'bg-primary text-primary-foreground border-transparent hover:opacity-90',
        outline: 'border-border bg-background text-foreground hover:bg-secondary',
        secondary: 'border-transparent bg-secondary text-secondary-foreground hover:opacity-90',
        ghost: 'border-transparent bg-transparent text-muted-foreground hover:bg-secondary hover:text-foreground',
        destructive: 'border-transparent bg-destructive text-destructive-foreground',
      },
      size: { default: 'h-9 px-3', sm: 'h-8 px-2', icon: 'size-8 p-0' },
    },
    defaultVariants: { variant: 'default', size: 'default' },
  },
)

type ButtonProps = ComponentProps<'button'> & VariantProps<typeof button> & { asChild?: boolean }
export function Button({ asChild, className, variant, size, type = 'button', ...props }: ButtonProps) {
  const Component = asChild ? Slot.Root : 'button'
  return (
    <Component
      data-slot="button"
      type={asChild ? undefined : type}
      className={cn(button({ variant, size }), className)}
      {...props}
    />
  )
}

export function Input({ type = 'text', className, ...props }: ComponentProps<'input'>) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        'min-w-0 rounded-md border border-solid border-border bg-background text-foreground placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50',
        className,
      )}
      {...props}
    />
  )
}

export function Switch({ className, ...props }: ComponentProps<typeof Primitive.Root>) {
  return (
    <Primitive.Root
      data-slot="switch"
      type="button"
      className={cn(
        'hd-control inline-flex h-5 w-9 shrink-0 cursor-pointer items-center justify-start rounded-full focus-visible:outline-2 focus-visible:outline-ring',
        className,
      )}
      {...props}
    >
      <Primitive.Thumb className="block size-4 translate-x-0.5 rounded-full bg-background transition-transform data-[state=checked]:translate-x-4.5" />
    </Primitive.Root>
  )
}

export function Tooltip({ text, children }: { text: string; children: React.ReactElement }) {
  return (
    <Hint.Provider delayDuration={400}>
      <Hint.Root>
        <Hint.Trigger asChild>{children}</Hint.Trigger>
        <Hint.Portal>
          <Hint.Content
            sideOffset={5}
            className="z-50 rounded-md bg-primary px-2 py-1 text-sm text-primary-foreground"
          >
            {text}
          </Hint.Content>
        </Hint.Portal>
      </Hint.Root>
    </Hint.Provider>
  )
}
