import { render, screen, fireEvent } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import { SecretDialog } from '../components/SecretDialog'
import { CategoryFilter } from '../components/CategoryFilter'
import { Secret } from '../lib/types'

const secret = (category: Secret['category']): Secret => ({ id: '1', title: 'Server key', category, createdAt: 1, updatedAt: 1 })

describe('secret types in the dashboard', () => {
  it('uses a masked multi-line field for SSH keys, with Show/Hide', () => {
    render(<SecretDialog open onOpenChange={() => {}} onSubmit={() => {}} initialData={secret('ssh-key')} mode="edit" />)
    const field = screen.getByLabelText('Secret Value')
    expect(field.tagName).toBe('TEXTAREA')
    expect(field.className).toContain('blur-sm')
    expect(screen.getByText(/BEGIN\/END lines/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /show/i }))
    expect(screen.getByLabelText('Secret Value').className).not.toContain('blur-sm')
  })

  it('keeps a password-type input for single-line secrets', () => {
    render(<SecretDialog open onOpenChange={() => {}} onSubmit={() => {}} initialData={secret('api-key')} mode="edit" />)
    const field = screen.getByLabelText('Secret Value') as HTMLInputElement
    expect(field.tagName).toBe('INPUT')
    expect(field.type).toBe('password')
  })

  it('keeps line breaks of a pasted certificate when saving', () => {
    const onSubmit = vi.fn()
    render(<SecretDialog open onOpenChange={() => {}} onSubmit={onSubmit} initialData={secret('certificate')} mode="edit" />)
    const pem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----'
    fireEvent.change(screen.getByLabelText('Secret Value'), { target: { value: pem } })
    fireEvent.submit(screen.getByLabelText('Secret Value').closest('form')!)
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ value: pem, category: 'certificate' }))
  })

  it('the filter bar shows only the types in use, plus the selected one', () => {
    render(<CategoryFilter selected="webhook" onSelect={() => {}} available={new Set(['password', 'ssh-key'])} />)
    const labels = screen.getAllByRole('button').map((b) => b.textContent)
    expect(labels).toEqual(['All', 'Password', 'Webhook URL', 'SSH Key'])
  })
})
