<?php

namespace App\Models;

use Database\Factories\SshConnectionFactory;
use Illuminate\Database\Eloquent\Attributes\Fillable;
use Illuminate\Database\Eloquent\Factories\HasFactory;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

#[Fillable(['user_id', 'name', 'host', 'port', 'login', 'password', 'note'])]
class SshConnection extends Model
{
    /** @use HasFactory<SshConnectionFactory> */
    use HasFactory;

    protected function casts(): array
    {
        return [
            // Пароль лежит зашифрованным ключом приложения.
            'password' => 'encrypted',
        ];
    }

    /** Наружу пароль не отдаём — только владельцу через тикет терминала. */
    protected $hidden = ['password'];

    /** @return BelongsTo<User, $this> */
    public function user(): BelongsTo
    {
        return $this->belongsTo(User::class);
    }
}
