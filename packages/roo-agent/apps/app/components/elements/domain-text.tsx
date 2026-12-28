import { type FC, Fragment } from 'react'

/**
 * A site's name that breaks after a dot when it needs a second line, and
 * inside a word only when that word alone is too long.
 */
export const DomainText: FC<{ domain: string }> = ({ domain }) => (
  <span className="wrap-anywhere min-w-0 text-balance">
    {domain.split('.').map((label, index) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: labels can repeat and never move
      <Fragment key={index}>
        {index > 0 && (
          <>
            .<wbr />
          </>
        )}
        {label}
      </Fragment>
    ))}
  </span>
)
