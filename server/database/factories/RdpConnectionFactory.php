<?php

namespace Database\Factories;

use App\Models\RdpConnection;
use App\Models\User;
use Illuminate\Database\Eloquent\Factories\Factory;

/** @extends Factory<RdpConnection> */
class RdpConnectionFactory extends Factory
{
    protected $model = RdpConnection::class;

    public function definition(): array
    {
        return [
            'user_id' => User::factory(),
            'name' => fake()->words(2, true),
            'host' => fake()->ipv4(),
            'port' => 3389,
            'login' => fake()->userName(),
            'domain' => null,
            'password' => fake()->password(),
            'note' => null,
        ];
    }
}
