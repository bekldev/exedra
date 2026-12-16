import { useMemo } from 'react'
import { encode } from 'uqr'

/** Renders a QR code as plain SVG rectangles, so no inline styles or images are needed. */
export function QrCode({ value, label }: { value: string; label: string }) {
  const matrix = useMemo(() => encode(value, { ecc: 'M', border: 2 }), [value])
  const size = matrix.size
  const cells: { x: number; y: number }[] = []
  matrix.data.forEach((row, y) =>
    row.forEach((on, x) => {
      if (on) cells.push({ x, y })
    }),
  )
  return (
    <svg
      className="qr"
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label={label}
      shapeRendering="crispEdges"
    >
      {cells.map((c) => (
        <rect key={`${c.x}-${c.y}`} className="on" x={c.x} y={c.y} width={1} height={1} />
      ))}
    </svg>
  )
}
