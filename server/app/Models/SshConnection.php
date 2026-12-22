<?php

namespace App\Models;

use Database\Factories\SshConnectionFactory;
use Illuminate\Database\Eloquent\Attributes\Fillable;
use Illuminate\Database\Eloquent\Factories\HasFactory;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

#[Fillable(['user_id', 'name', 'host', 'port', 'login', 'password', 'private_key', 'key_passphrase', 'note', 'session_timeout'])]
class SshConnection extends Model
{
    /** @use HasFactory<SshConnectionFactory> */
    use HasFactory;

    protected function casts(): array
    {
        return [
            // Секреты лежат зашифрованными ключом приложения.
            'password' => 'encrypted',
            'private_key' => 'encrypted',
            'key_passphrase' => 'encrypted',
        ];
    }

    /** Наружу секреты не отдаём — только владельцу через тикет терминала. */
    protected $hidden = ['password', 'private_key', 'key_passphrase'];

    /** Кажущиеся наружу флаги авторизации — что настроено, без самих секретов. */
    protected $appends = ['has_password', 'has_private_key'];

    public function getHasPasswordAttribute(): bool
    {
        return $this->password !== null && $this->password !== '';
    }

    public function getHasPrivateKeyAttribute(): bool
    {
        return $this->private_key !== null && $this->private_key !== '';
    }

    /** Хватает ли данных для авторизации без интерактивного ввода пароля. */
    public function hasAuth(): bool
    {
        return $this->has_password || $this->has_private_key;
    }

    /** @return BelongsTo<User, $this> */
    public function user(): BelongsTo
    {
        return $this->belongsTo(User::class);
    }
}
